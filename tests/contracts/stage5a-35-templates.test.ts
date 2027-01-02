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
  createSystemIdGenerator,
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
  type DeleteProjectTemplateResponse,
  type DeleteTaskTemplateResponse,
  type ProjectResponse,
  type ProjectSectionListResponse,
  type ProjectTemplateListResponse,
  type ProjectTemplateResponse,
  type TaskListResponse,
  type TaskResponse,
  type TaskTemplateListResponse,
  type TaskTemplateResponse,
} from "@prood/contracts";
import type { UserId } from "@prood/domain";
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

const AUTH_SECRET = "test-secret-for-stage5a-pr35-templates-contracts";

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
    tempDir = mkdtempSync(join(tmpdir(), "prood-5a-35-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5a_35_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  });

  const harness: Harness = {
    driver,
    db,
    app,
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
  key?: string,
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    origin: "http://prood.test",
  };
  if (key) headers["Idempotency-Key"] = key;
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
    data: (text ? JSON.parse(text) : {}) as T,
  };
}

describe("Stage 5A PR 35 Contracts: Task & Project Templates", () => {
  it("supports TaskTemplate CRUD, isolation, version conflicts, and shared-createTaskInTx apply (Dev keys, offsets, idempotency, viewer audit, atomic rollback)", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const member = await signUpUser(h, "member@example.com", "Member");
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");
    const outsider = await signUpUser(h, "outsider@example.com", "Outsider");

    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Template WS",
        slug: "template-ws",
      })
    ).data.workspace.id;

    await api(h, admin.jar, "PATCH", `/api/v1/workspaces/${wsId}/settings`, {
      expectedUpdatedAt: (await api<{settings: {updatedAt: string}}>(h, admin.jar, "GET", `/api/v1/workspaces/${wsId}/settings`)).data.settings.updatedAt,
      devProjectsEnabled: true,
      timezone: "UTC",
    });
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: member.userId,
      role: "member",
    });
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: viewer.userId,
      role: "viewer",
    });

    const devProject = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Platform Dev",
      })
    ).data.project;
    await api(h, admin.jar, "POST", `/api/v1/projects/${devProject.id}/dev-settings/enable`, {
      prefix: "PLAT",
    });

    const privProject = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Private Security",
        visibility: "private",
      })
    ).data.project;

    // Viewer cannot create template (403)
    const verifyDeniedTaskTemplatesPost = await guardRejectedWrite(h.db, ["task_templates"], {
      workspace_id: wsId, event_type: "task_template.create.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: wsId, reason_code: "FORBIDDEN",
    }, "task_template.create");
    const viewerCreate = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/task-templates`,
      {
        name: "Blocked",
        payload: { title: "Nope" },
      },
    );
    expect(viewerCreate.status).toBe(403);
    await verifyDeniedTaskTemplatesPost();

    // Member creates project-scoped template on devProject
    const createdTplRes = await api<TaskTemplateResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/task-templates`,
      {
        projectId: devProject.id,
        name: "Incident Runbook",
        description: "Triaging production issues",
        payload: {
          title: "Investigate outage",
          description: "Collect logs & metrics",
          taskKind: "task",
          progress: 10,
          statusCategory: "in_progress",
          startOffsetDays: 1,
          dueOffsetDays: 4,
          subtasks: [
            { title: "Capture heap snapshot", dueOffsetDays: 2 },
            { title: "Publish postmortem", taskKind: "milestone", dueOffsetDays: 4 },
          ],
        },
      },
    );
    expect(createdTplRes.status).toBe(201);
    const tpl = createdTplRes.data.template;
    expect(tpl.version).toBe(1);

    // Outsider gets 403/404 on workspace/template
    expect(
      (
        await api<ApiErrorResponse>(
          h,
          outsider.jar,
          "GET",
          `/api/v1/workspaces/${wsId}/task-templates`,
        )
      ).status,
    ).toBe(403);
    const verifyForeignTemplateEdit = await guardRejectedWrite(h.db, ["task_templates"], null);
    expect(
      (
        await api<ApiErrorResponse>(
          h,
          outsider.jar,
          "PATCH",
          `/api/v1/task-templates/${tpl.id}`,
          { name: "Hijack" },
        )
      ).status,
    ).toBe(404);
    await verifyForeignTemplateEdit();

    const verifyEdit = await guardRejectedWrite(h.db, ["task_templates"]);
    expect((await api(h, member.jar, "PATCH", `/api/v1/task-templates/${tpl.id}`,
      { name: "Missing version" })).status).toBe(400);
    await verifyEdit();
    // Optimistic version conflict & update
    const badPatch = await api<ApiErrorResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/task-templates/${tpl.id}`,
      { name: "Stale", expectedVersion: 99 },
    );
    expect(badPatch.status).toBe(409);
    await verifyEdit();

    const updatedTpl = await api<TaskTemplateResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/task-templates/${tpl.id}`,
      { name: "Incident Runbook v2", expectedVersion: 1 },
    );
    expect(updatedTpl.status).toBe(200);
    expect(updatedTpl.data.template.version).toBe(2);

    const missing = () => h.app.request(`http://prood.test/api/v1/projects/${devProject.id}/task-templates/${tpl.id}/apply`, {
      method: "POST",
      headers: { origin: "http://prood.test", cookie: admin.jar.toHeader(), "content-type": "application/json" },
      body: JSON.stringify({ title: "Investigate DB latency", baseDate: "2026-12-10" }),
    });
    expect((await Promise.all([missing(), missing()])).map(r => r.status)).toEqual([400, 400]);

    // Apply in Dev project with explicit baseDate & idempotencyKey
    const applyOnce = () => api<ApplyTaskTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${tpl.id}/apply`,
      {
        title: "Investigate DB latency",
        baseDate: "2026-12-10",
        idempotencyKey: "tpl-apply-001",
      },
    );
    const pair = await Promise.all([applyOnce(), applyOnce()]);
    expect(pair.map(r => r.status)).toEqual([201, 201]);
    expect(pair.map(r => r.data.idempotentReplay).sort()).toEqual([false, true]);
    const applied1 = pair.find(r => !r.data.idempotentReplay)!;
    expect(pair[0].data.task.id).toBe(pair[1].data.task.id);
    expect(applied1.data.task.title).toBe("Investigate DB latency");
    expect(applied1.data.task.issueKey).toBe("PLAT-1");
    expect(applied1.data.task.progress).toBe(10);
    expect(applied1.data.task.startOn).toBe("2026-12-11");
    expect(applied1.data.task.dueOn).toBe("2026-12-14");
    expect(applied1.data.subtasks).toHaveLength(2);
    expect(applied1.data.subtasks[0]!.issueKey).toBe("PLAT-2");
    expect(applied1.data.subtasks[0]!.dueOn).toBe("2026-12-12");
    expect(applied1.data.subtasks[1]!.taskKind).toBe("milestone");
    expect(applied1.data.subtasks[1]!.issueKey).toBe("PLAT-3");
    expect(applied1.data.idempotentReplay).toBe(false);

    // Same idempotencyKey + same params -> replay without allocating PLAT-4
    const replayed = await api<ApplyTaskTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${tpl.id}/apply`,
      {
        title: "Investigate DB latency",
        baseDate: "2026-12-10",
      },
      "tpl-apply-001",
    );
    expect(replayed.status).toBe(201);
    expect(replayed.data.idempotentReplay).toBe(true);
    expect(replayed.data.task.id).toBe(applied1.data.task.id);
    expect(replayed.data.subtasks.map((s) => s.id)).toEqual(
      applied1.data.subtasks.map((s) => s.id),
    );

    const mixed = await api(h, admin.jar, "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${tpl.id}/apply`,
      { idempotencyKey: "another-key" }, "tpl-apply-001");
    expect(mixed.status).toBe(400);

    // Conflicting params under same idempotencyKey -> 409 CONFLICT
    const conflict = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${tpl.id}/apply`,
      {
        title: "Different title",
        baseDate: "2026-12-10",
        idempotencyKey: "tpl-apply-001",
      },
    );
    expect(conflict.status).toBe(409);

    // Viewer apply -> 403 and persists task.create.denied audit event
    const viewerApply = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${tpl.id}/apply`,
      {},
    );
    expect(viewerApply.status).toBe(403);
    const deniedCount = await h.db.uow.run(async (repos) => {
      const items = await repos.outbox.listAll();
      return items.filter(
        (e) =>
          e.workspaceId === wsId &&
          e.eventType === "task.create.denied" &&
          e.outcome === "denied",
      ).length;
    });
    expect(deniedCount).toBeGreaterThanOrEqual(1);

    // Atomic rollback: build a depth-14 ancestor chain so the template root creates at depth 15
    // (14 + 1 < MAX_PARENT_HOPS=16) and the template subtask hits depth 16, triggering atomic rollback.
    let chainParentId: string | undefined;
    for (let depth = 0; depth < 15; depth += 1) {
      const node = (
        await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${devProject.id}/tasks`, {
          title: `Chain ${depth}`,
          ...(chainParentId ? { parentTaskId: chainParentId } : {}),
        })
      ).data.task;
      chainParentId = node.id;
    }
    const failedApply = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${tpl.id}/apply`,
      { parentTaskId: chainParentId! },
    );
    expect(failedApply.status).toBe(400);
    // Root from failed template apply must be rolled back (zero subtasks left under chainParentId)
    const subCountUnderChainLeaf = await h.db.uow.run(async (repos) =>
      (await repos.tasks.listSubtasks(chainParentId! as never)).length,
    );
    expect(subCountUnderChainLeaf).toBe(0);

    // Cannot apply devProject's template into privProject (different project scope)
    const crossProj = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privProject.id}/task-templates/${tpl.id}/apply`,
      {},
    );
    expect(crossProj.status).toBe(404);

    // List project context vs workspace-only
    const listRes = await api<TaskTemplateListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/task-templates?projectId=${devProject.id}`,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.templates.some((x) => x.id === tpl.id)).toBe(true);

    // Delete template rejects stale expectedVersion via JSON body and deletes cleanly on matching version
    const verifyDelete = await guardRejectedWrite(h.db, ["task_templates"]);
    expect((await api(h, admin.jar, "DELETE", `/api/v1/task-templates/${tpl.id}`, {})).status).toBe(400);
    await verifyDelete();
    const staleDelRes = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/task-templates/${tpl.id}`,
      { expectedVersion: 99 },
    );
    expect(staleDelRes.status).toBe(409);
    await verifyDelete();

    const delRes = await api<DeleteTaskTemplateResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/task-templates/${tpl.id}`,
      { expectedVersion: 2 },
    );
    expect(delRes.status).toBe(200);
    expect(delRes.data.deleted).toBe(true);
    const taskAudits = await h.db.uow.run(repos => repos.outbox.listByWorkspace(wsId));
    for (const [eventType, actorUserId] of [
      ["task_template.created", member.userId], ["task_template.updated", member.userId],
      ["task_template.applied", admin.userId], ["task_template.deleted", admin.userId],
    ] as const) {
      expect(taskAudits.filter(e => e.targetId === tpl.id && e.eventType === eventType), eventType)
        .toEqual([expect.objectContaining({ actorUserId, outcome: "succeeded", targetType: "task_template" })]);
    }

    // Moving a template-applied task into a private project blocks idempotent replay for a non-member
    const privMemberTpl = (
      await api<TaskTemplateResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/task-templates`,
        { name: "Move isolation", payload: { title: "Moved Secret" } },
      )
    ).data.template;
    const memberApplied = await api<ApplyTaskTemplateResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${privMemberTpl.id}/apply`,
      { idempotencyKey: "member-move-isolation" },
    );
    expect(memberApplied.status).toBe(201);
    const moveRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${memberApplied.data.task.id}/move`,
      {
        projectId: privProject.id,
        expectedVersion: memberApplied.data.task.version,
      },
    );
    expect(moveRes.status).toBe(200);
    const verifyPrivateReplay = await guardRejectedWrite(h.db, [...taskTargets, "task_templates", "issue_key_counters"], {
      workspace_id: wsId, actor_user_id: member.userId, channel: "web",
      event_type: "task.read.denied", target_id: memberApplied.data.task.id, reason_code: "FORBIDDEN",
    });
    const replayAfterPrivateMove = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${devProject.id}/task-templates/${privMemberTpl.id}/apply`,
      { idempotencyKey: "member-move-isolation" },
    );
    expect(replayAfterPrivateMove.status).toBe(404);
    await verifyPrivateReplay();
  });

  it("snapshots projects (including Dev project inherited subtasks -> general template) and applies ProjectTemplate cleanly", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");

    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "PT WS",
        slug: "pt-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "PATCH", `/api/v1/workspaces/${wsId}/settings`, {
      expectedUpdatedAt: (await api<{settings: {updatedAt: string}}>(h, admin.jar, "GET", `/api/v1/workspaces/${wsId}/settings`)).data.settings.updatedAt,
      devProjectsEnabled: true,
      timezone: "UTC",
    });
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: viewer.userId,
      role: "viewer",
    });

    const devSrc = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Source Dev",
        color: "violet",
        icon: "layers",
        projectStatus: "on_track",
      })
    ).data.project;
    await api(h, admin.jar, "POST", `/api/v1/projects/${devSrc.id}/dev-settings/enable`, {
      prefix: "SRC",
    });

    const sec = (
      await api<{ section: { id: string } }>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${devSrc.id}/sections`,
        { name: "Design" },
      )
    ).data.section;
    const rootTask = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${devSrc.id}/tasks`, {
        title: "Wireframes",
        sectionId: sec.id,
        startOn: "2026-12-07",
        dueOn: "2026-12-10",
      })
    ).data.task;
    await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${devSrc.id}/tasks`, {
      title: "Review typography",
      parentTaskId: rootTask.id,
      dueOn: "2026-12-09",
    });

    // Save Dev project with includeTasks=true -> captures inherited subtasks & normalizes kind to "general"
    const ptCreate = await api<ProjectTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates`,
      {
        name: "Product Launch Blueprint",
        description: "Captured from SRC",
        sourceProjectId: devSrc.id,
        includeTasks: true,
      },
    );
    expect(ptCreate.status).toBe(201);
    const pt = ptCreate.data.template;
    const listedProjects = await api<{ templates: { id: string }[] }>(
      h, admin.jar, "GET", `/api/v1/workspaces/${wsId}/project-templates`);
    expect(listedProjects.status).toBe(200);
    expect(listedProjects.data.templates.map(template => template.id)).toContain(pt.id);
    expect(pt.payload.kind).toBe("general");
    expect(pt.payload.sections.map((s) => s.name)).toContain("Design");
    expect(pt.payload.tasks).toHaveLength(1);
    expect(pt.payload.tasks[0]!.subtasks).toHaveLength(1);
    expect(pt.payload.tasks[0]!.subtasks[0]!.title).toBe("Review typography");

    // Viewer cannot apply project template -> 403 + project.create.denied
    const verifyDeniedApplyPost = await guardRejectedWrite(h.db, ["project_templates", "project_template_versions", "projects", "project_sections", "project_memberships", ...taskTargets], {
      workspace_id: wsId, event_type: "project.create.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: wsId, reason_code: "FORBIDDEN",
    });
    const viewerApply = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates/${pt.id}/apply`,
      { name: "Blocked Project" },
    );
    expect(viewerApply.status).toBe(403);
    await verifyDeniedApplyPost();

    // Apply project template with shifted baseDate
    const applied = await api<ApplyProjectTemplateResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates/${pt.id}/apply`,
      {
        name: "Launch Q1",
        baseDate: "2027-01-10",
        color: "emerald",
      },
    );
    expect(applied.status).toBe(201);
    expect(applied.data.project.kind).toBe("general");
    expect(applied.data.project.color).toBe("emerald");
    expect(applied.data.createdSectionCount).toBeGreaterThanOrEqual(1);
    expect(applied.data.createdTaskCount).toBe(2);

    const newProjSections = await api<ProjectSectionListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${applied.data.project.id}/sections`,
    );
    const designSection = newProjSections.data.sections.find(
      (s) => s.name === "Design",
    );
    expect(designSection).toBeDefined();

    const newTasks = (
      await api<TaskListResponse>(
        h,
        admin.jar,
        "GET",
        `/api/v1/projects/${applied.data.project.id}/tasks`,
      )
    ).data.tasks;
    const wf = newTasks.find((t) => t.title === "Wireframes")!;
    const sub = newTasks.find((t) => t.title === "Review typography")!;
    expect(wf.sectionId).toBe(designSection!.id);
    expect(wf.startOn).toBe("2027-01-10");
    expect(wf.dueOn).toBe("2027-01-13");
    expect(sub.parentTaskId).toBe(wf.id);
    expect(sub.dueOn).toBe("2027-01-12");

    // List and delete project template
    const listRes = await api<ProjectTemplateListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/project-templates`,
    );
    expect(listRes.data.templates.some((x) => x.id === pt.id)).toBe(true);

    const templatePath = `/api/v1/project-templates/${pt.id}`;
    const verifyProject = await guardRejectedWrite(h.db, ["project_templates", "project_template_versions"]);
    expect((await api(h, admin.jar, "DELETE", templatePath, {})).status).toBe(400);
    await verifyProject();
    expect((await api(h, admin.jar, "PATCH", templatePath, { name: "Missing" })).status).toBe(400);
    await verifyProject();
    expect((await api(h, admin.jar, "PATCH", templatePath, { name: "Stale", expectedVersion: 99 })).status).toBe(409);
    await verifyProject();
    // Delete project template rejects stale version in JSON body and succeeds on matching version
    const staleDelPt = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/project-templates/${pt.id}`,
      { expectedVersion: 99 },
    );
    expect(staleDelPt.status).toBe(409);
    await verifyProject();

    const renamed = await api<ProjectTemplateResponse>(h, admin.jar, "PATCH", templatePath,
      { name: "Updated snapshot", expectedVersion: pt.version });
    expect(renamed.status).toBe(200);
    expect(renamed.data.template).toMatchObject({ id: pt.id, name: "Updated snapshot", version: pt.version + 1 });

    const delPt = await api<DeleteProjectTemplateResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/project-templates/${pt.id}`,
      { expectedVersion: renamed.data.template.version },
    );
    expect(delPt.status).toBe(200);
    expect(delPt.data.deleted).toBe(true);
    const projectAudits = await h.db.uow.run(repos => repos.outbox.listByWorkspace(wsId));
    for (const eventType of [
      "project_template.created", "project_template.updated", "project_template.applied", "project_template.deleted",
    ]) {
      expect(projectAudits.filter(e => e.targetId === pt.id && e.eventType === eventType), eventType)
        .toEqual([expect.objectContaining({
          actorUserId: admin.userId, outcome: "succeeded", targetType: "project_template",
        })]);
    }

    // Oversized subtask snapshot (>30 subtasks under 1 parent) must reject with 400 rather than truncating
    for (let i = 0; i < 30; i += 1) {
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${devSrc.id}/tasks`, {
        title: `Extra Sub ${i}`,
        parentTaskId: rootTask.id,
      });
    }
    const oversizedSnapshot = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates`,
      {
        name: "Oversized Subtask Snapshot",
        sourceProjectId: devSrc.id,
        includeTasks: true,
      },
    );
    expect(oversizedSnapshot.status).toBe(400);

    // Source project containing unsupported grandchild nesting must reject with 400 rather than dropping descendants
    const nestSrc = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Nested Snapshot Src",
      })
    ).data.project;
    const nestRoot = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${nestSrc.id}/tasks`, {
        title: "Root",
      })
    ).data.task;
    const nestChild = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${nestSrc.id}/tasks`, {
        title: "Child",
        parentTaskId: nestRoot.id,
      })
    ).data.task;
    await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${nestSrc.id}/tasks`, {
      title: "Grandchild",
      parentTaskId: nestChild.id,
    });
    const nestedSnapshot = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates`,
      {
        name: "Nested Unsupported Snapshot",
        sourceProjectId: nestSrc.id,
        includeTasks: true,
      },
    );
    expect(nestedSnapshot.status).toBe(400);
  });

  it("exposes list_templates, apply_task_template, and apply_project_template FastMCP tools with scope checks", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "MCP Tpl WS",
        slug: "mcp-tpl-ws",
      })
    ).data.workspace.id;
    const proj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "MCP Target",
      })
    ).data.project;

    const ttm = (
      await api<TaskTemplateResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/task-templates`,
        { name: "TPL Task", payload: { title: "MCP Created Task" } },
      )
    ).data.template;
    const ptm = (
      await api<ProjectTemplateResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/project-templates`,
        { name: "TPL Project", sourceProjectId: proj.id, includeTasks: false },
      )
    ).data.template;

    const identityRow = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", admin.userId)
      .executeTakeFirstOrThrow();

    const verifier: McpTokenVerifier = {
      async verifyBearerToken(headers) {
        const auth = headers.get("authorization");
        const scopes =
          auth === "Bearer read"
            ? [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE]
            : [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE];
        return {
          ok: true,
          token: {
            subject: identityRow.auth_subject,
            clientId: "cli_test",
            scopes,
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

    await grantTestClient(h.db.uow, "cli_test");
    const mcp = createProodMcpServer({
      resource: "http://prood.test/mcp",
      trustedOrigins: ["http://prood.test"],
      clock: h.clock,
      uow: h.db.uow,
      idGenerator: createSystemIdGenerator(),
      tokenVerifier: verifier,
    });

    const init = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer read",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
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

    async function callMcp(authToken: string, id: number, name: string, args: unknown) {
      return mcp.handleRequest(
        new Request("http://prood.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${authToken}`,
            "mcp-session-id": sid,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
    }

    const listRes = await callMcp("read", 2, "list_templates", {
      workspaceId: wsId,
      projectId: proj.id,
    });
    expect(listRes.status).toBe(200);
    const listRpc = (await parseMcpJsonOrSse(listRes)) as {
      result: { content: Array<{ text: string }> };
    };
    const listed = JSON.parse(listRpc.result.content[0]!.text) as {
      taskTemplates: Array<{ id: string }>;
      projectTemplates: Array<{ id: string }>;
    };
    expect(listed.taskTemplates.some((t) => t.id === ttm.id)).toBe(true);
    expect(listed.projectTemplates.some((t) => t.id === ptm.id)).toBe(true);

    // Read-only token must fail 403 on write apply tools
    const deniedApply = await callMcp("read", 3, "apply_task_template", { idempotencyKey: "test-op-0",
      projectId: proj.id,
      templateId: ttm.id,
    });
    expect(deniedApply.status).toBe(403);

    // Write session applies both templates
    const writeInit = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer write",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      }),
    );
    const writeSid = writeInit.headers.get("mcp-session-id")!;

    const applyTaskRes = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer write",
          "mcp-session-id": writeSid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "apply_task_template",
            arguments: { idempotencyKey: "test-retry-0", projectId: proj.id, templateId: ttm.id },
          },
        }),
      }),
    );
    expect(applyTaskRes.status).toBe(200);
    const appliedTaskRpc = (await parseMcpJsonOrSse(applyTaskRes)) as {
      result: { content: Array<{ text: string }> };
    };
    expect(
      (JSON.parse(appliedTaskRpc.result.content[0]!.text) as ApplyTaskTemplateResponse)
        .task.title,
    ).toBe("MCP Created Task");

    const appliedTask = JSON.parse(appliedTaskRpc.result.content[0]!.text) as ApplyTaskTemplateResponse;
    const sameTask = await api<ApplyTaskTemplateResponse>(h, admin.jar, "POST",
      `/api/v1/projects/${proj.id}/task-templates/${ttm.id}/apply`, { idempotencyKey: "test-retry-0" });
    expect(sameTask.data).toMatchObject({ idempotentReplay: true, task: { id: appliedTask.task.id } });
    const anotherTask = await api<ApplyTaskTemplateResponse>(h, admin.jar, "POST",
      `/api/v1/projects/${proj.id}/task-templates/${ttm.id}/apply`, { idempotencyKey: "test-retry-1" });
    expect(anotherTask.status).toBe(201);
    expect(anotherTask.data.idempotentReplay).toBe(false);
    expect(anotherTask.data.task.id).not.toBe(appliedTask.task.id);

    const applyProjRes = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer write",
          "mcp-session-id": writeSid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "apply_project_template",
            arguments: {
              workspaceId: wsId,
              templateId: ptm.id,
              name: "MCP Spawned Project",
            },
          },
        }),
      }),
    );
    expect(applyProjRes.status).toBe(200);
    const appliedProjRpc = (await parseMcpJsonOrSse(applyProjRes)) as {
      result: { content: Array<{ text: string }> };
    };
    expect(
      (JSON.parse(appliedProjRpc.result.content[0]!.text) as ApplyProjectTemplateResponse)
        .project.name,
    ).toBe("MCP Spawned Project");
  });

  it("upgrades v36 -> v37 safely and preserves templates across encrypted backup/restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));
    const idGen = createSystemIdGenerator();

    async function seedAndVerifyTemplates(db: KyselyBackedDatabaseClient) {
      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await db.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

      const wksId = idGen.next("wks");
      const usrId = idGen.next("usr");
      const ttmId = idGen.next("ttm");
      const ptmId = idGen.next("ptm");
      const now = "2026-12-07T02:00:00.000Z";

      await db.uow.run(async (repos) => {
        await repos.users.create({
          id: usrId,
          email: "mig37@example.com",
          displayName: "Mig37",
          isInstanceAdmin: true,
          createdAt: now,
        });
        await repos.workspaces.create({
          id: wksId,
          name: "Mig37 WS",
          slug: "mig37-ws",
          createdAt: now,
        });
        await repos.taskTemplates.create({
          id: ttmId,
          workspaceId: wksId,
          projectId: null,
          name: "Persisted TTM",
          description: "",
          payloadJson: JSON.stringify({
            title: "Task",
            description: "",
            taskKind: "task",
            progress: 0,
            statusCategory: null,
            startOffsetDays: null,
            dueOffsetDays: null,
            subtasks: [],
          }),
          createdByUserId: usrId,
          createdAt: now,
        });
        await repos.projectTemplates.create({
          id: ptmId,
          workspaceId: wksId,
          name: "Persisted PTM",
          description: "",
          payloadJson: JSON.stringify({
            kind: "general",
            visibility: "workspace",
            description: "",
            color: null,
            icon: null,
            projectStatus: null,
            statuses: [],
            sections: [],
            tasks: [],
          }),
          createdByUserId: usrId,
          createdAt: now,
        });
      });
      return { wksId, ttmId, ptmId };
    }

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-35-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "bak.enc");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 36 });
      const seeded = await seedAndVerifyTemplates(srcDb);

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
          expect((await repos.taskTemplates.findById(seeded.ttmId))?.name).toBe(
            "Persisted TTM",
          );
          expect((await repos.projectTemplates.findById(seeded.ptmId))?.name).toBe(
            "Persisted PTM",
          );
        });
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_35_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_35_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: srcSchema,
      });
      await srcDb.migrate({ targetVersion: 36 });
      const seeded = await seedAndVerifyTemplates(srcDb);

      const pgDir = mkdtempSync(join(tmpdir(), "prood-35-pg-bak-"));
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
          expect((await repos.taskTemplates.findById(seeded.ttmId))?.name).toBe(
            "Persisted TTM",
          );
          expect((await repos.projectTemplates.findById(seeded.ptmId))?.name).toBe(
            "Persisted PTM",
          );
        });
      } finally {
        await dstDb.close();
      }
    }
  });
});
