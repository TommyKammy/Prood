import { fixtureWrite } from "../fixture-submission.js";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
} from "@prood/application";
import type {
  ApiErrorResponse,
  CreateWorkspaceResponse,
  DueChangeRequestResponse,
  ListApprovalDelegationsResponse,
  PortfolioListResponse,
  PortfolioResponse,
  ProjectGithubWebhookResponse,
  ProjectResponse,
  TaskResponse,
  UpdateUserOutOfOfficeResponse,
  WorkspaceMemberListResponse,
} from "@prood/contracts";
import type {
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { AuthorizationEvaluatorPort } from "@prood/application";
import {
  createProodAccessKitEvaluator,
  type Rule,
} from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createAiSecretCipher } from "@prood/integration-llm";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  exportPostgresSchemaSnapshot,
  importPostgresSchemaSnapshot,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-stage5b-hardening-a-secret-32c";
const CIPHER_KEY = "prood-stage5b-hardening-a-cipher-key";

class CookieJar {
  private readonly cookies = new Map<string, string>();
  updateFrom(res: Response) {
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

function targetDriver(): "sqlite" | "postgres" {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
}

interface Harness {
  driver: "sqlite" | "postgres";
  schemaName: string | null;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  authzEvaluator: ReturnType<typeof createProodAccessKitEvaluator>;
  workflowApprovals: ReturnType<typeof createWorkflowApprovalUseCases>;
  idGenerator: ReturnType<typeof createSystemIdGenerator>;
  clock: { now: () => Date; advanceMs: (ms: number) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const extraCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
  while (extraCleanups.length > 0) {
    await extraCleanups.pop()!();
  }
});

async function createIsolatedDb(prefix: string): Promise<{
  driver: "sqlite" | "postgres";
  db: KyselyBackedDatabaseClient;
  tempDir: string | null;
  schemaName: string | null;
}> {
  const driver = targetDriver();
  if (driver === "sqlite") {
    const tempDir = mkdtempSync(join(tmpdir(), `${prefix}-`));
    return {
      driver,
      db: createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") }),
      tempDir,
      schemaName: null,
    };
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
  }
  const schemaName = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await createPostgresSchema(databaseUrl, schemaName);
  return {
    driver,
    db: createPostgresDatabase({
      connectionString: databaseUrl,
      schema: schemaName,
    }),
    tempDir: null,
    schemaName,
  };
}

async function createHarness(options?: {
  mode?: "off" | "shadow" | "dual";
  extraDeniesForWorkspace?: (workspaceId: string) => readonly Rule[];
  denyTaskWriteIds?: Set<string>;
}): Promise<Harness> {
  const iso = await createIsolatedDb("prood_5b_ha");
  const driver = iso.driver;
  const db = iso.db;

  let currentMs = Date.parse("2026-12-08T10:00:00.000Z");
  const clock = {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
  };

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
  const baseEvaluator = createProodAccessKitEvaluator({
    mode: options?.mode ?? "dual",
    extraDeniesForWorkspace: options?.extraDeniesForWorkspace,
    clock: clock.now,
  });
  const authzEvaluator: ReturnType<typeof createProodAccessKitEvaluator> = {
    ...baseEvaluator,
    evaluate(input) {
      if (
        options?.denyTaskWriteIds &&
        input.action === "write" &&
        input.resourceType === "task" &&
        options.denyTaskWriteIds.has(input.resourceId)
      ) {
        return {
          allowed: false,
          mode: baseEvaluator.getMode(),
          matched: false,
          deniedByDualEnforcement: true,
          reasonCode: "TEST_PER_TASK_WRITE_DENY",
          policyRef: {
            id: "prood_policy_task",
            revision: 1,
            digest: "sha256_test",
            semanticsVersion: "strict/1",
          },
        };
      }
      return baseEvaluator.evaluate(input);
    },
  };
  const workflowApprovals = createWorkflowApprovalUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator: authzEvaluator as AuthorizationEvaluatorPort,
  });

  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    authzEvaluator,
    workflowApprovals,
    aiSecretCipher: createAiSecretCipher(CIPHER_KEY),
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    routeRateLimit: false,
  });

  const harness: Harness = {
    driver,
    schemaName: iso.schemaName,
    db,
    app,
    authzEvaluator,
    workflowApprovals,
    idGenerator,
    clock,
    async close() {
      await db.close();
      if (iso.tempDir) rmSync(iso.tempDir, { recursive: true, force: true });
      if (iso.schemaName && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, iso.schemaName);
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
      ...(jar ? { cookie: jar.toHeader() } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  const text = await res.text();
  const data = (text ? JSON.parse(text) : {}) as T;
  return { status: res.status, data };
}

function signGithubPayload(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

const driver = targetDriver();

describe(`Stage 5B Hardening-5Ba Contracts (${driver})`, () => {
  it("upgrades non-destructively from v43 to v44 idempotently and creates Stage 5B hardening indexes", async () => {
    const iso = await createIsolatedDb("prood_5b_ha_upg");
    extraCleanups.push(async () => {
      await iso.db.close();
      if (iso.tempDir) rmSync(iso.tempDir, { recursive: true, force: true });
      if (iso.schemaName && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, iso.schemaName);
      }
    });

    const v43 = await iso.db.migrate({ targetVersion: 43 });
    expect(v43.currentVersion).toBe(43);

    const upgraded = await iso.db.migrate();
    expect(upgraded).toEqual({ appliedVersions: [44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
    const rerun = await iso.db.migrate();
    expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

    const expectedIndexes = [
      "tasks_cycle_deleted_idx",
      "tasks_triage_merged_into_idx",
      "user_workspace_ooo_delegations_delegation_idx",
      "approval_delegations_active_ws_idx",
    ];

    if (driver === "sqlite") {
      const rows = await iso.db.kysely.executeQuery<{ name: string }>({
        sql: `SELECT name FROM sqlite_master WHERE type = 'index'`,
        parameters: [],
        query: { kind: "SelectQueryNode" } as never,
        queryId: { queryId: "5b-sqlite-idx-check" },
      });
      const names = new Set(rows.rows.map((r) => r.name));
      for (const idx of expectedIndexes) {
        expect(names.has(idx)).toBe(true);
      }
    } else {
      const rows = await iso.db.kysely.executeQuery<{ indexname: string }>({
        sql: `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`,
        parameters: [],
        query: { kind: "SelectQueryNode" } as never,
        queryId: { queryId: "5b-pg-idx-check" },
      });
      const names = new Set(rows.rows.map((r) => r.indexname));
      for (const idx of expectedIndexes) {
        expect(names.has(idx)).toBe(true);
      }
    }
  });

  if (driver === "postgres") {
    it("P0: Postgres logical snapshot restore succeeds on reverse-ordered triage_merged_into_task_id and mutual task self-FKs", async () => {
      const h = await createHarness();
      const alice = await signUpUser(h, "pg-restore@example.com", "Alice", true);
      const wsRes = await httpJson<CreateWorkspaceResponse>(
        h.app,
        alice.jar,
        "POST",
        "/api/v1/workspaces",
        { slug: "pg-restore-5ba", name: "PG Restore 5Ba" },
      );
      expect(wsRes.status).toBe(201);
      const wsId = wsRes.data.workspace.id;

      const prjRes = await httpJson<ProjectResponse>(
        h.app,
        alice.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Restore Project", kind: "general", visibility: "workspace" },
      );
      expect(prjRes.status).toBe(201);
      const projectId = prjRes.data.project.id;

      // Create taskA BEFORE taskB, then merge taskA -> taskB (A precedes B with forward FK)
      const taskARes = await httpJson<TaskResponse>(
        h.app,
        alice.jar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        { title: "Duplicate earlier task" },
      );
      const taskBRes = await httpJson<TaskResponse>(
        h.app,
        alice.jar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        { title: "Canonical later task" },
      );
      const taskAId = taskARes.data.task.id;
      const taskBId = taskBRes.data.task.id;

      const mergeRes = await httpJson<TaskResponse>(
        h.app,
        alice.jar,
        "POST",
        `/api/v1/projects/${projectId}/triage/${taskAId}/decide`,
        {
          expectedVersion: 1,
          decision: "merge",
          duplicateOfTaskId: taskBId,
        },
      );
      expect(mergeRes.status).toBe(200);

      // Also construct a mutual self-FK between taskC (parent = taskD) and taskD (merged into = taskC)
      const taskCRes = await httpJson<TaskResponse>(
        h.app,
        alice.jar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        { title: "Task C" },
      );
      const taskDRes = await httpJson<TaskResponse>(
        h.app,
        alice.jar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        { title: "Task D" },
      );
      const taskCId = taskCRes.data.task.id;
      const taskDId = taskDRes.data.task.id;

      await h.db.kysely
        .updateTable("tasks")
        .set({ parent_task_id: taskDId })
        .where("id", "=", taskCId)
        .execute();
      await h.db.kysely
        .updateTable("tasks")
        .set({ triage_merged_into_task_id: taskCId, triage_state: "merged" })
        .where("id", "=", taskDId)
        .execute();

      const snapDir = mkdtempSync(join(tmpdir(), "prood-pg-snap-5ba-"));
      const clonedSchema = `prood_5ba_rest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      extraCleanups.push(async () => {
        rmSync(snapDir, { recursive: true, force: true });
        if (process.env.DATABASE_URL) {
          await dropPostgresSchema(process.env.DATABASE_URL, clonedSchema);
        }
      });

      const snapPath = join(snapDir, "snapshot.json");
      await exportPostgresSchemaSnapshot({
        connectionString: process.env.DATABASE_URL!,
        schema: h.schemaName!,
        outputPath: snapPath,
      });

      await importPostgresSchemaSnapshot({
        connectionString: process.env.DATABASE_URL!,
        schema: clonedSchema,
        inputPath: snapPath,
      });

      const clonedDb = createPostgresDatabase({
        connectionString: process.env.DATABASE_URL!,
        schema: clonedSchema,
      });
      extraCleanups.push(() => clonedDb.close());

      const restoredRows = await clonedDb.kysely
        .selectFrom("tasks")
        .select(["id", "parent_task_id", "triage_merged_into_task_id"])
        .where("id", "in", [taskAId, taskBId, taskCId, taskDId])
        .execute();
      const byId = new Map(restoredRows.map((r) => [r.id, r]));
      expect(byId.get(taskAId)?.triage_merged_into_task_id).toBe(taskBId);
      expect(byId.get(taskCId)?.parent_task_id).toBe(taskDId);
      expect(byId.get(taskDId)?.triage_merged_into_task_id).toBe(taskCId);
    });
  }

  it("denies non-admin audit_log access in Dual mode without AccessKit mismatches and blocks cross-tenant triage merge oracles & per-task write denies", async () => {
    const denyTaskWriteIds = new Set<string>();
    const h = await createHarness({
      mode: "dual",
      denyTaskWriteIds,
    });
    const admin = await signUpUser(h, "admin-authz@example.com", "Admin", true);
    const member = await signUpUser(h, "member-authz@example.com", "Member");
    const viewer = await signUpUser(h, "viewer-authz@example.com", "Viewer");
    const outsider = await signUpUser(h, "outsider-authz@example.com", "Outsider", true);

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "authz-5ba", name: "AuthZ 5Ba" },
    );
    const wsId = wsRes.data.workspace.id;
    await httpJson(h.app, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: member.userId,
      role: "member",
    });
    await httpJson(h.app, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: viewer.userId,
      role: "viewer",
    });

    const prjOpen = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Open Prj", kind: "general", visibility: "workspace" },
    );
    const openId = prjOpen.data.project.id;

    const prjPriv = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Private Prj", kind: "general", visibility: "private" },
    );
    const privId = prjPriv.data.project.id;

    const otherWsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      outsider.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "other-ws-5ba", name: "Other WS" },
    );
    const otherPrjRes = await httpJson<ProjectResponse>(
      h.app,
      outsider.jar,
      "POST",
      `/api/v1/workspaces/${otherWsRes.data.workspace.id}/projects`,
      { name: "Other Prj", kind: "general", visibility: "workspace" },
    );
    const otherTaskRes = await httpJson<TaskResponse>(
      h.app,
      outsider.jar,
      "POST",
      `/api/v1/projects/${otherPrjRes.data.project.id}/tasks`,
      { title: "Cross-tenant secret task" },
    );
    const privTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${privId}/tasks`,
      { title: "Private project secret task" },
    );
    const sourceTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${openId}/tasks`,
      { title: "Triage candidate" },
    );

    // 1. Audit log scope: member & viewer denied (403) with ZERO AccessKit shadow/dual mismatches
    const memberAudit = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/audit/scope`,
    );
    expect(memberAudit.status).toBe(403);
    const viewerAudit = await httpJson<ApiErrorResponse>(
      h.app,
      viewer.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/audit/scope`,
    );
    expect(viewerAudit.status).toBe(403);
    expect(h.authzEvaluator.getStatus().stats.mismatches).toBe(0);

    // 2. Triage merge existence oracle: nonexistent, cross-tenant, and private project all return 404
    const fakeId = "tsk_01m00000000000000000000099";
    for (const targetId of [fakeId, otherTaskRes.data.task.id, privTaskRes.data.task.id]) {
      const mergeTry = await httpJson<ApiErrorResponse>(
        h.app,
        member.jar,
        "POST",
        `/api/v1/projects/${openId}/triage/${sourceTaskRes.data.task.id}/decide`,
        {
          expectedVersion: 1,
          decision: "merge",
          duplicateOfTaskId: targetId,
        },
      );
      expect(mergeTry.status).toBe(404);
    }

    // 3. Per-task AccessKit task:write deny blocks decideTriageTask with 403
    denyTaskWriteIds.add(sourceTaskRes.data.task.id);
    const deniedWrite = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${openId}/triage/${sourceTaskRes.data.task.id}/decide`,
      { expectedVersion: 1, decision: "accept" },
    );
    expect(deniedWrite.status).toBe(403);
    denyTaskWriteIds.clear();

    // 4. Disabled assignee rejected on triage decide
    const disabledUser = await signUpUser(h, "disabled-assign@example.com", "Disabled");
    await httpJson(h.app, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: disabledUser.userId,
      role: "member",
    });
    const disableUser = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${disabledUser.userId}/disable`,
      {},
    );
    expect(disableUser.status).toBe(200);
    const assignDisabled = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${openId}/triage/${sourceTaskRes.data.task.id}/decide`,
      {
        expectedVersion: 1,
        decision: "accept",
        assigneeId: disabledUser.userId,
      },
    );
    expect(assignDisabled.status).toBe(400);
  });

  it("revokes approval delegations & OOO links on user disable and workspace removal, and cleans capacities", async () => {
    const h = await createHarness({ mode: "dual" });
    const admin = await signUpUser(h, "admin-del@example.com", "Admin", true);
    const alice = await signUpUser(h, "alice-del@example.com", "Alice");
    const bob = await signUpUser(h, "bob-del@example.com", "Bob");
    const charlie = await signUpUser(h, "charlie-del@example.com", "Charlie");

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "del-revoke-5ba", name: "Del Revoke 5Ba" },
    );
    const wsId = wsRes.data.workspace.id;
    for (const u of [alice, bob, charlie]) {
      await httpJson(h.app, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
        userId: u.userId,
        role: "member",
      });
    }

    // Set capacity for Alice so we can verify removal cleans it
    const capRes = await httpJson(
      h.app,
      alice.jar,
      "PUT",
      `/api/v1/workspaces/${wsId}/capacities/${alice.userId}`,
      { weeklyCapacityTasks: 10, weeklyCapacityHours: 32, defaultTaskHours: 4 },
    );
    expect(capRes.status).toBe(200);

    // Alice grants OOO delegation to Bob
    const oooStart = new Date(h.clock.now().getTime() - 60_000).toISOString();
    const oooEnd = new Date(h.clock.now().getTime() + 7_200_000).toISOString();
    const oooRes = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      alice.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: oooStart,
        endsAt: oooEnd,
        workspaceId: wsId,
        delegateApprovalsToUserId: bob.userId,
      },
    );
    expect(oooRes.status).toBe(200);
    expect(oooRes.data.delegationId).toBeTruthy();

    // Create a single-approver policy naming Alice, plus a pending approval
    await h.workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "single",
      revision: 1,
      mode: "single",
      approvalMs: 60_000,
      approvers: [alice.userId],
    });
    const prjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Approval Prj", kind: "general", visibility: "workspace" },
    );
    const taskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjRes.data.project.id}/tasks`,
      { title: "Need approval", dueOn: "2027-02-01" },
    );
    const dueReq = await httpJson<DueChangeRequestResponse>(
      h.app,
      charlie.jar,
      "POST",
      `/api/v1/tasks/${taskRes.data.task.id as TaskPublicId}/due-change-requests?workspaceId=${wsId}`,
      { requestedDueOn: "2027-02-10" },
    );
    expect(dueReq.status).toBe(201);
    const createdApproval = await h.workflowApprovals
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
      throw new Error("Expected created approval");
    }

    // Remove Alice from workspace -> revokes Alice's delegation, clears OOO link & capacity
    const rmAlice = await httpJson(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${wsId}/members/${alice.userId}?expectedMembershipVersion=${encodeURIComponent(
        (await httpJson<{members: {userId: string; membershipVersion: string}[]}>(
          h.app, admin.jar, "GET", `/api/v1/workspaces/${wsId}/members`,
        )).data.members.find(m => m.userId === alice.userId)!.membershipVersion,
      )}`,
    );
    expect(rmAlice.status).toBe(200);

    // Bob can no longer approve on behalf of removed Alice
    const bobAnswer = await httpJson(
      h.app,
      bob.jar,
      "POST",
      `/api/v1/approval-requests/${createdApproval.requestId}/answer?workspaceId=${wsId}`,
      { answer: "approve", onBehalfOfUserId: alice.userId },
    );
    expect(bobAnswer.status).toBe(403);

    const aliceCapAfter = await h.db.uow.run((repos) =>
      repos.portfolios.findUserCapacity(wsId, alice.userId),
    );
    expect(aliceCapAfter).toBeNull();
    const aliceOooLinkAfter = await h.db.uow.run((repos) =>
      repos.users.findOooDelegationLink!(wsId, alice.userId),
    );
    expect(aliceOooLinkAfter).toBeNull();

    // Charlie enables OOO delegation to Bob, then Bob is disabled -> Charlie's member row must not show disabled Bob
    const charlieOoo = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      charlie.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, charlie.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: oooStart,
        endsAt: oooEnd,
        workspaceId: wsId,
        delegateApprovalsToUserId: bob.userId,
      },
    );
    expect(charlieOoo.status).toBe(200);

    const disableBob = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${bob.userId}/disable`,
      {},
    );
    expect(disableBob.status).toBe(200);

    const membersRes = await httpJson<WorkspaceMemberListResponse>(
      h.app,
      charlie.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/members`,
    );
    expect(membersRes.status).toBe(200);
    const charlieRow = membersRes.data.members.find((m) => m.userId === charlie.userId);
    expect(charlieRow?.outOfOffice?.delegatedToUserId).toBeUndefined();

    const charlieDelegList = await httpJson<ListApprovalDelegationsResponse>(
      h.app,
      charlie.jar,
      "GET",
      `/api/v1/approval-delegations?workspaceId=${wsId}`,
    );
    expect(
      charlieDelegList.data.granted.every((d) => d.status === "revoked"),
    ).toBe(true);
  });

  it("rolls back malformed GitHub webhook deliveries so replays never report processed, and enforces Portfolio AC-37 delete/count protections", async () => {
    const h = await createHarness({ mode: "dual" });
    const admin = await signUpUser(h, "admin-wh@example.com", "Admin", true);
    const member = await signUpUser(h, "member-wh@example.com", "Member");

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "wh-ptf-5ba", name: "WH Ptf 5Ba" },
    );
    const wsId = wsRes.data.workspace.id;
    await httpJson(h.app, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: member.userId,
      role: "member",
    });

    const openPrj = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Open", kind: "general", visibility: "workspace" },
    );
    const privPrj = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Priv", kind: "general", visibility: "private" },
    );

    // 1. Setup GitHub webhook on openPrj
    const whRes = await httpJson<ProjectGithubWebhookResponse>(
      h.app,
      admin.jar,
      "PUT",
      `/api/v1/projects/${openPrj.data.project.id}/github-webhook`,
      { repositoryFullName: "acme/prood-app", enabled: true },
    );
    expect(whRes.status).toBe(200);
    const whId = whRes.data.webhook!.id;
    const secret = whRes.data.generatedSecret!;

    const malformedBody = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/prood-app" },
      pull_request: { title: "Missing number field" },
    });
    const sendMalformed = async () =>
      h.app.request(`http://prood.test/api/webhooks/github/${whId}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "del-malformed-1",
          "x-hub-signature-256": signGithubPayload(secret, malformedBody),
        },
        body: malformedBody,
      });

    const firstTry = await sendMalformed();
    expect(firstTry.status).toBe(400);
    // Replay of the exact same failed delivery must STILL fail (never commit a 'received' row & return 200 processed)
    const secondTry = await sendMalformed();
    expect(secondTry.status).toBe(400);

    // 2. Portfolio AC-37 protections: admin creates portfolio with hidden private project -> member cannot delete it
    const ptfRes = await httpJson<PortfolioResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/portfolios`,
      {
        name: "Executive Portfolio",
        projectIds: [openPrj.data.project.id, privPrj.data.project.id],
      },
    );
    expect(ptfRes.status).toBe(201);
    const ptfId = ptfRes.data.portfolio.id;
    const ptfVersion = ptfRes.data.portfolio.version;

    const memberDelete = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "DELETE",
      `/api/v1/workspaces/${wsId}/portfolios/${ptfId}?expectedVersion=${ptfVersion}`,
    );
    expect(memberDelete.status).toBe(403);

    // Member updating visible projects on a portfolio they own or can access does not observe hidden private project count via cap
    const visibleProjects: ProjectId[] = [openPrj.data.project.id];
    const memberSet = await httpJson<PortfolioResponse>(
      h.app,
      member.jar,
      "PUT",
      `/api/v1/workspaces/${wsId}/portfolios/${ptfId}/projects`,
      { projectIds: visibleProjects, expectedVersion: ptfVersion },
    );
    expect(memberSet.status).toBe(200);
    // Private project link remains preserved for admin
    const adminList = await httpJson<PortfolioListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/portfolios`,
    );
    expect(adminList.status).toBe(200);
    const adminPtf = adminList.data.portfolios.find((p) => p.id === ptfId);
    expect(adminPtf?.projectIds).toEqual([
      openPrj.data.project.id,
      privPrj.data.project.id,
    ]);
  });
});
