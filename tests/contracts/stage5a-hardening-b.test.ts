import { fixtureWrite } from "../fixture-submission.js";
import { grantTestClient } from "../grant-mcp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  type McpTokenVerifier,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type ApiErrorResponse,
  type ApplyProjectTemplateResponse,
  type ApplyTaskTemplateResponse,
  type CreateWorkspaceResponse,
  type GenerateCsvExportResponse,
  type ImportTasksCsvResponse,
  type ProjectResponse,
  type ProjectTemplateResponse,
  type StartCsvExportResponse,
  type TaskListResponse,
  type TaskResponse,
  type TaskTemplateResponse,
} from "@prood/contracts";
import type { TaskPublicId, UserId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-stage5a-hardening-b-secret-32c";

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
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  idGenerator: ReturnType<typeof createSystemIdGenerator>;
  clock: { now: () => Date; advanceMs: (ms: number) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function createHarness(): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-07T06:00:00.000Z");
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
    tempDir = mkdtempSync(join(tmpdir(), "prood-5a-hardening-b-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5a_hb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    origin: "http://prood.test",
  };
  if (jar) {
    const cookie = jar.toHeader();
    if (cookie) headers.cookie = cookie;
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await h.app.request(`http://prood.test${path}`, fixtureWrite(path, init));
  if (jar) jar.updateFrom(res);
  const text = await res.text();
  const data = (text ? JSON.parse(text) : null) as T;
  return { status: res.status, data };
}

async function parseMcpJsonOrSse(res: Response): Promise<{
  status: number;
  json?: {
    result?: unknown;
    error?: { code: number; message: string };
  };
}> {
  const text = await res.text();
  if (!text) return { status: res.status };
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    return {
      status: res.status,
      json: dataLine ? (JSON.parse(dataLine) as { result?: unknown; error?: { code: number; message: string } }) : undefined,
    };
  }
  return {
    status: res.status,
    json: JSON.parse(text) as { result?: unknown; error?: { code: number; message: string } },
  };
}

describe("Stage 5A Hardening-5Ab Contracts", () => {
  it("supports CSV export->import round-trip (with milestone progress=50) and rejects ambiguous exact duplicate sections", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "CSV Roundtrip WS",
        slug: "csv-roundtrip-ws",
      })
    ).data.workspace.id;

    const srcProj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Export Source",
        visibility: "workspace",
      })
    ).data.project;
    const dstProj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Import Target",
        visibility: "workspace",
      })
    ).data.project;

    const srcSec = (
      await api<{ section: { id: string } }>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${srcProj.id}/sections`,
        { name: "Stage Gate" },
      )
    ).data.section;
    await api(h, admin.jar, "POST", `/api/v1/projects/${dstProj.id}/sections`, {
      name: "Stage Gate",
    });

    await api(h, admin.jar, "POST", `/api/v1/projects/${srcProj.id}/tasks`, {
      title: "GA Milestone",
      sectionId: srcSec.id,
      taskKind: "milestone",
      progress: 50,
      dueOn: "2026-12-20",
    });

    const expStart = (
      await api<StartCsvExportResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${srcProj.id}/csv-exports`,
        {},
      )
    ).data;
    await api<GenerateCsvExportResponse>(h, admin.jar, "POST", expStart.generatePath, {
      downloadToken: expStart.downloadToken,
    });
    const csvRes = await h.app.request(`http://prood.test${expStart.downloadPath}`, {
      method: "POST",
      headers: {
        origin: "http://prood.test",
        cookie: admin.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ downloadToken: expStart.downloadToken }),
    });
    expect(csvRes.status).toBe(200);
    const csvPayload = await csvRes.text();

    // Round-trip exported CSV directly into target project
    const impRes = await h.app.request(
      `http://prood.test/api/v1/projects/${dstProj.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: csvPayload,
      },
    );
    expect(impRes.status).toBe(201);
    const impBody = (await impRes.json()) as ImportTasksCsvResponse;
    expect(impBody.importedCount).toBe(1);

    const dstTasks = (
      await api<TaskListResponse>(h, admin.jar, "GET", `/api/v1/projects/${dstProj.id}/tasks`)
    ).data.tasks;
    expect(dstTasks).toHaveLength(1);
    expect(dstTasks[0]!.title).toBe("GA Milestone");
    expect(dstTasks[0]!.taskKind).toBe("milestone");
    expect(dstTasks[0]!.progress).toBe(50);

    // Create duplicate exact section name in target project -> CSV import rejects as ambiguous
    await api(h, admin.jar, "POST", `/api/v1/projects/${dstProj.id}/sections`, {
      name: "Stage Gate",
    });
    const ambRes = await h.app.request(
      `http://prood.test/api/v1/projects/${dstProj.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: "title,section\nDuplicate Test,Stage Gate\n",
      },
    );
    expect(ambRes.status).toBe(400);
    const ambErr = (await ambRes.json()) as {
      error?: { details?: { errors?: Array<{ message: string }> } };
    };
    expect(ambErr.error?.details?.errors?.[0]?.message).toContain(
      "Ambiguous project section",
    );
  });

  it("hardens task/project template authorization, replay after deletion, deduplication, and done-status reset", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");
    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Template Hardening WS",
        slug: "tpl-hardening-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: viewer.userId,
      role: "viewer",
    });

    const p1 = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Src Project",
        visibility: "workspace",
      })
    ).data.project;
    const p2 = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Other Project",
        visibility: "workspace",
      })
    ).data.project;
    const doneStatus = p1.statuses.find((s) => s.category === "done")!;
    const todoStatus = p1.statuses.find((s) => s.category === "todo")!;

    // Reject payload.kind = "development"
    const devTplRes = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates`,
      {
        name: "Invalid Dev Template",
        payload: {
          kind: "development",
          visibility: "workspace",
          statuses: [],
          sections: [],
          tasks: [],
        },
      },
    );
    expect(devTplRes.status).toBe(400);

    // Viewer gets 403 on applyTaskTemplate even with an idempotencyKey
    const tTpl = (
      await api<TaskTemplateResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/task-templates`,
        {
          name: "Deploy Checklist",
          projectId: p1.id,
          payload: {
            title: "Deploy Service",
            description: "",
            taskKind: "task",
            progress: 0,
            statusCategory: "todo",
            startOffsetDays: 0,
            dueOffsetDays: 2,
            subtasks: [{ title: "Verify Smoke", dueOffsetDays: 1 }],
          },
        },
      )
    ).data.template;

    const viewerApply = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/projects/${p1.id}/task-templates/${tTpl.id}/apply`,
      { idempotencyKey: "tpl-idem-1" },
    );
    expect(viewerApply.status).toBe(403);

    // Apply idempotently as admin, move subtask out of project, delete template, replay still succeeds without leaked subtask
    const applied = await api<ApplyTaskTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${p1.id}/task-templates/${tTpl.id}/apply`,
      { idempotencyKey: "tpl-idem-1" },
    );
    expect(applied.status).toBe(201);
    expect(applied.data.subtasks).toHaveLength(1);
    const movedSub = applied.data.subtasks[0]!;
    const moveRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${movedSub.id}/move`,
      { projectId: p2.id, expectedVersion: movedSub.version },
    );
    expect(moveRes.status).toBe(200);
    await api(h, admin.jar, "DELETE", `/api/v1/task-templates/${tTpl.id}`);

    const replay = await api<ApplyTaskTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${p1.id}/task-templates/${tTpl.id}/apply`,
      { idempotencyKey: "tpl-idem-1" },
    );
    expect(replay.status).toBe(201);
    expect(replay.data.idempotentReplay).toBe(true);
    expect(replay.data.subtasks).toHaveLength(0);

    // createProjectTemplate(sourceProjectId) deduplicates case-variant sections & resets done tasks/progress
    const secA = (
      await api<{ section: { id: string } }>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${p1.id}/sections`,
        { name: "Sprint" },
      )
    ).data.section;
    await api(h, admin.jar, "POST", `/api/v1/projects/${p1.id}/sections`, {
      name: "sprint",
    });
    await api(h, admin.jar, "POST", `/api/v1/projects/${p1.id}/tasks`, {
      title: "Done Before Capture",
      sectionId: secA.id,
      statusId: doneStatus.id,
      progress: 100,
    });

    const pTpl = await api<ProjectTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates`,
      {
        name: "Deduped Project Template",
        sourceProjectId: p1.id,
        includeTasks: true,
      },
    );
    expect(pTpl.status).toBe(201);
    expect(pTpl.data.template.payload.sections.map((s) => s.name)).toEqual(["Sprint"]);
    const capturedTask = pTpl.data.template.payload.tasks.find(
      (t) => t.title === "Done Before Capture",
    )!;
    expect(capturedTask.progress).toBe(0);
    expect(capturedTask.statusName).toBe(todoStatus.name);

    // statusName missing in template payload falls back to statusCategory
    const fallbackTpl = (
      await api<ProjectTemplateResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/project-templates`,
        {
          name: "Category Fallback Template",
          payload: {
            kind: "general",
            visibility: "workspace",
            statuses: [
              { name: "Open", category: "todo" },
              { name: "Active", category: "in_progress" },
            ],
            sections: [],
            tasks: [
              {
                title: "Falls Back To Active",
                statusCategory: "in_progress",
              },
            ],
          },
        },
      )
    ).data.template;
    const appliedProj = await api<ApplyProjectTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates/${fallbackTpl.id}/apply`,
      { name: "Applied Fallback" },
    );
    expect(appliedProj.status).toBe(201);
    const activeStatusId = appliedProj.data.project.statuses.find(
      (s) => s.name === "Active",
    )!.id;
    const appliedTasks = (
      await api<TaskListResponse>(
        h,
        admin.jar,
        "GET",
        `/api/v1/projects/${appliedProj.data.project.id}/tasks`,
      )
    ).data.tasks;
    expect(appliedTasks[0]!.statusId).toBe(activeStatusId);
  });

  it("preserves recurrence when an approved agent change_set only changes status", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const approver = await signUpUser(h, "approver@example.com", "Approver");
    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Approval Recurrence WS",
        slug: "apr-rec-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: approver.userId,
      role: "member",
    });
    const proj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Approval Recurrence Proj",
        visibility: "workspace",
      })
    ).data.project;
    const doneStatus = proj.statuses.find((s) => s.category === "done")!;
    const sourceTask = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${proj.id}/tasks`, {
        title: "Standup Prep",
        dueOn: "2026-12-10",
      })
    ).data.task;

    await api(h, admin.jar, "PUT", `/api/v1/tasks/${sourceTask.id}/recurrence`, {
      frequency: "daily",
      interval: 2,
    });

    const approvals = createWorkflowApprovalUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
    });
    await approvals.upsertPolicy({
      workspaceId: wsId,
      policyId: "agent-change.project-lead",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [approver.userId],
    });
    const op = await approvals.openChangeSetOperation({
      workspaceId: wsId,
      requesterUserId: admin.userId,
      agentId: "agent-rec",
      changes: [{ taskRef: sourceTask.id, statusId: doneStatus.id }],
    });
    const port = approvals.createApprovalPort(wsId);
    const ctrl = new AbortController();
    const created = await port.create(
      {
        tenantId: wsId,
        operationId: op.id,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: "r-rec",
        nodeId: "review",
      },
      `apr:${op.id}`,
      ctrl.signal,
    );
    if (created.status !== "created") {
      throw new Error(`expected created, got ${JSON.stringify(created)}`);
    }
    await approvals.answerApproval({
      workspaceId: wsId,
      actorUserId: approver.userId,
      requestId: created.requestId,
      answer: "approve",
      requestKey: `ans:${created.requestId}`,
    });

    const cmdPort = approvals.createHostCommandPort(wsId);
    const outcome = await cmdPort.execute(
      { type: "apply", commandId: "apply-rec-1", operationId: op.id, input: {} },
      ctrl.signal,
    );
    expect(outcome.status).toBe("succeeded");

    const tasksAfter = (
      await api<TaskListResponse>(h, admin.jar, "GET", `/api/v1/projects/${proj.id}/tasks`)
    ).data.tasks;
    expect(tasksAfter).toHaveLength(1);
    expect(tasksAfter[0]).toMatchObject({ id: sourceTask.id, statusId: doneStatus.id, completedAt: null });
    const completed = await api<TaskResponse>(h, admin.jar, "PATCH", `/api/v1/tasks/${sourceTask.id}`, {
      expectedVersion: tasksAfter[0]!.version, completedAt: "2026-12-10T12:00:00Z",
    });
    expect(completed.data.nextRecurringTask).toMatchObject({ title: "Standup Prep", dueOn: "2026-12-12" });

    // Status-only approvals across two projects leave both recurring tasks open.
    const projB = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Approval Recurrence Proj B",
        visibility: "workspace",
      })
    ).data.project;
    const doneStatusB = projB.statuses.find((s) => s.category === "done")!;
    const tA = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${proj.id}/tasks`, {
        title: "Rebalance Rec A",
        dueOn: "2026-12-10",
      })
    ).data.task;
    const tB = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${projB.id}/tasks`, {
        title: "Rebalance Rec B",
        dueOn: "2026-12-10",
      })
    ).data.task;
    await api(h, admin.jar, "PUT", `/api/v1/tasks/${tA.id}/recurrence`, {
      frequency: "daily",
      interval: 1,
    });
    await api(h, admin.jar, "PUT", `/api/v1/tasks/${tB.id}/recurrence`, {
      frequency: "daily",
      interval: 1,
    });
    const tightTailKey = `${"z".repeat(27)}${"v".repeat(24)}`;
    await h.db.uow.run(async (repos) => {
      await repos.tasks.bulkUpdateSortOrders(
        [
          { id: tA.id, sortOrder: tightTailKey },
          { id: tB.id, sortOrder: tightTailKey },
        ],
        h.clock.now().toISOString(),
      );
    });
    const op2 = await approvals.openChangeSetOperation({
      workspaceId: wsId,
      requesterUserId: admin.userId,
      agentId: "agent-rec-rebal",
      changes: [
        { taskRef: tA.id, statusId: doneStatus.id },
        { taskRef: tB.id, statusId: doneStatusB.id },
      ],
    });
    const created2 = await port.create(
      {
        tenantId: wsId,
        operationId: op2.id,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: "r-rec-rebal",
        nodeId: "review",
      },
      `apr:${op2.id}`,
      ctrl.signal,
    );
    if (created2.status !== "created") {
      throw new Error(`expected created, got ${JSON.stringify(created2)}`);
    }
    await approvals.answerApproval({
      workspaceId: wsId,
      actorUserId: approver.userId,
      requestId: created2.requestId,
      answer: "approve",
      requestKey: `ans:${created2.requestId}`,
    });
    const outcome2 = await cmdPort.execute(
      { type: "apply", commandId: "apply-rec-rebal-1", operationId: op2.id, input: {} },
      ctrl.signal,
    );
    expect(outcome2.status).toBe("succeeded");
    const tasksBAfter = (
      await api<TaskListResponse>(h, admin.jar, "GET", `/api/v1/projects/${projB.id}/tasks`)
    ).data.tasks;
    expect(tasksBAfter).toHaveLength(1);
    expect(tasksBAfter[0]).toMatchObject({ id: tB.id, statusId: doneStatusB.id, completedAt: null });
    const unchangedA = await api<TaskResponse>(h, admin.jar, "GET", `/api/v1/tasks/${tA.id}`);
    expect(unchangedA.data.task).toMatchObject({ statusId: doneStatus.id, completedAt: null });
  });

  it("enforces FastMCP scopes & .strict() on recurrence tools, supports taskKind/progress/includeArchived, and emits fail-closed template SSE", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const outsider = await signUpUser(h, "outsider@example.com", "Outsider");
    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "MCP & SSE WS",
        slug: "mcp-sse-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: outsider.userId,
      role: "member",
    });

    const pubProj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Public Proj",
        visibility: "workspace",
      })
    ).data.project;
    const privProj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Private Proj",
        visibility: "private",
      })
    ).data.project;
    const archProj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Archived Proj",
        visibility: "workspace",
      })
    ).data.project;
    await api(h, admin.jar, "POST", `/api/v1/projects/${archProj.id}/archive`, {
      expectedVersion: archProj.version,
    });
    const tsk = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${pubProj.id}/tasks`, {
        title: "MCP Task",
      })
    ).data.task;

    // Template SSE: outsider opens subscription before templates created
    const realtime = createRealtimeUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
    });
    const outsiderSub = await realtime.openSubscription(
      { userId: outsider.userId, actorType: "user", channel: "web" },
      wsId,
    );
    expect(outsiderSub.ok).toBe(true);
    if (!outsiderSub.ok) throw new Error("expected ok");

    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/project-templates`, {
      name: "Shared Project Template",
      payload: { kind: "general", visibility: "workspace", statuses: [], sections: [], tasks: [] },
    });
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/task-templates`, {
      name: "Private Task Template",
      projectId: privProj.id,
      payload: { title: "Secret Tpl", subtasks: [] },
    });
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/task-templates`, {
      name: "Public Task Template",
      projectId: pubProj.id,
      payload: { title: "Public Tpl", subtasks: [] },
    });

    const poll = await realtime.pollSubscription(
      { userId: outsider.userId, actorType: "user", channel: "web" },
      wsId,
      outsiderSub.parsedCursor,
    );
    expect(poll.status).toBe("ok");
    if (poll.status === "ok") {
      const eventTypes = poll.items.map((e) => e.eventType);
      expect(eventTypes).toContain("project_template.created");
      // Exactly 1 task_template.created (for pubProj, NOT privProj!)
      const tplCreatedEvents = poll.items.filter(
        (e) => e.eventType === "task_template.created",
      );
      expect(tplCreatedEvents).toHaveLength(1);
      expect(tplCreatedEvents[0]!.projectId).toBe(pubProj.id);
    }

    // FastMCP HTTP scope + strict + view tab schemas + includeArchived
    const identityRow = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", admin.userId)
      .executeTakeFirstOrThrow();

    const tokenVerifier: McpTokenVerifier = {
      verifyBearerToken: async (headers) => {
        const auth = headers.get("authorization");
        if (auth !== "Bearer read-token" && auth !== "Bearer write-token") {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description: "Unauthorized",
          };
        }
        return {
          ok: true,
          token: {
            subject: identityRow.auth_subject,
            clientId: "mcp-5ab",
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
    await grantTestClient(h.db.uow, "mcp-5ab");
    const mcp = createProodMcpServer({
      resource: "http://prood.test/mcp",
      trustedOrigins: ["http://prood.test"],
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      tokenVerifier,
      realtimeHub: createRealtimeHub(),
    });

    const openMcp = async (bearer: string) => {
      const init = await mcp.handleRequest(
        new Request("http://prood.test/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearer}`,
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
      return init.headers.get("mcp-session-id")!;
    };

    const readSid = await openMcp("read-token");
    // Write tool with read-only token denied at scope check (403)
    const deniedUpsert = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer read-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": readSid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "upsert_task_recurrence",
            arguments: { taskRef: tsk.id, frequency: "daily", interval: 1 },
          },
        }),
      }),
    );
    expect(deniedUpsert.status).toBe(403);

    const writeSid = await openMcp("write-token");
    const callWrite = (id: number, name: string, args: Record<string, unknown>) =>
      mcp.handleRequest(
        new Request("http://prood.test/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer write-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": writeSid,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );

    // Extra unknown field rejected by .strict()
    const strictReject = await parseMcpJsonOrSse(
      await callWrite(2, "get_task_recurrence", {
        taskRef: tsk.id,
        unexpectedField: true,
      }),
    );
    const strictRejected =
      Boolean(strictReject.json?.error) ||
      Boolean((strictReject.json?.result as { isError?: boolean } | undefined)?.isError);
    expect(strictRejected).toBe(true);

    // create_project_view accepts taskKind filter & progress column/sortBy
    const viewTabRes = await parseMcpJsonOrSse(
      await callWrite(3, "create_project_view", { idempotencyKey: "test-op-0",
        projectId: pubProj.id,
        name: "Milestones by Progress",
        viewKind: "list",
        filters: { taskKind: ["milestone"] },
        layout: { sortBy: "progress", columnOrder: ["progress", "status"] },
      }),
    );
    expect(viewTabRes.json?.error).toBeUndefined();

    // list_projects with includeArchived=true includes archived project
    const activeOnly = await parseMcpJsonOrSse(
      await callWrite(4, "list_projects", { workspaceId: wsId }),
    );
    expect(JSON.stringify(activeOnly.json?.result)).not.toContain(archProj.id);

    const withArch = await parseMcpJsonOrSse(
      await callWrite(5, "list_projects", {
        workspaceId: wsId,
        includeArchived: true,
      }),
    );
    expect(JSON.stringify(withArch.json?.result)).toContain(archProj.id);
    expect(tsk.id).toBeTruthy();
    // Keep TS happy for unused TaskPublicId import if needed
    const _checkTid: TaskPublicId = tsk.id;
    expect(_checkTid).toBe(tsk.id);
  });
});
