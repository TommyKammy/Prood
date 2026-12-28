import { runJournaledRestoreCli } from "../journaled-restore.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type {
  MeResponse,
  ProjectDto,
  TaskDto,
  TaskListResponse,
} from "@prood/contracts";
import { parseBackupKeyMaterial } from "@prood/persistence-common";
import {
  createPostgresDatabase,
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
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  callMcpTool,
  connectMcp,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  issueGrantedToken,
  startE2EServer,
  todayIso,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

const MEMBER2_EMAIL = "e2e-member2@example.com";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let member1Jar: CookieJar;
let member2Jar: CookieJar;
let viewerJar: CookieJar;
let workspaceId = "";
let devProject: ProjectDto;
let privateProject: ProjectDto;
let customStartStatusId = "";
let adminId = "";
let member1Id = "";
let member2Id = "";
let viewerId = "";
let releaseTaskId = "";
let deletedTaskId = "";
let privateTaskId = "";
let winnerUserId = "";
let winningStartEventId = "";

let adminContext: BrowserContext;
let adminPage: Page;
let viewerContext: BrowserContext;
let viewerPage: Page;

const pageErrors: string[] = [];
const cspViolations: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodReleaseCsp", (_source, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as {
          __proodReleaseCsp?: (message: string) => void;
        }
      ).__proodReleaseCsp?.(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
}

async function loginBrowser(
  browser: Browser,
  email: string,
  password: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await context.newPage();
  await trackPage(page);
  await page.goto("/");
  await page.locator("[data-login-form]").waitFor();
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click('[data-login-form] button[type="submit"]');
  await page.locator('[data-nav-view="list"]').waitFor();
  return { context, page };
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer({ withAuditWorker: true });

  // 1. Bootstrap initial admin via CLI token -> create workspace -> invite member1, member2, viewer.
  adminJar = await bootstrapAdmin(server);
  const workspace = await createWorkspace(
    server,
    adminJar,
    "Initial Release Workspace",
    "release-ws",
  );
  workspaceId = workspace.id;

  // Fix workspace timezone to UTC for deterministic boundary verification.
  const tzRes = await api(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/settings`,
    {
      method: "PATCH",
      jar: adminJar,
      json: {
        expectedUpdatedAt: (await api<{ settings: { updatedAt: string } }>(
          server.baseURL, `/api/v1/workspaces/${workspaceId}/settings`, { jar: adminJar },
        )).data.settings.updatedAt,
        devProjectsEnabled: true, timezone: "UTC" },
    },
  );
  expect(tzRes.status).toBe(200);

  member1Jar = await inviteUser(server, adminJar, workspaceId, MEMBER_EMAIL, "member");
  member2Jar = await inviteUser(server, adminJar, workspaceId, MEMBER2_EMAIL, "member");
  viewerJar = await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");

  const [meAdmin, me1, me2, meViewer] = await Promise.all([
    api<MeResponse>(server.baseURL, "/api/v1/me", { jar: adminJar }),
    api<MeResponse>(server.baseURL, "/api/v1/me", { jar: member1Jar }),
    api<MeResponse>(server.baseURL, "/api/v1/me", { jar: member2Jar }),
    api<MeResponse>(server.baseURL, "/api/v1/me", { jar: viewerJar }),
  ]);
  adminId = meAdmin.data.user.id;
  member1Id = me1.data.user.id;
  member2Id = me2.data.user.id;
  viewerId = meViewer.data.user.id;

  // 2. Create Dev project + add custom status "In Review" + enable dev prefix "REL".
  devProject = await createProject(
    server,
    adminJar,
    workspaceId,
    "Release Core",
    "workspace",
  );
  const statusRes = await api<{ status: { id: string; name: string } }>(
    server.baseURL,
    `/api/v1/projects/${devProject.id}/statuses`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "In Review", category: "in_progress" },
    },
  );
  expect(statusRes.status).toBe(201);
  customStartStatusId = statusRes.data.status.id;

  const enableDevRes = await api(
    server.baseURL,
    `/api/v1/projects/${devProject.id}/dev-settings/enable`,
    {
      method: "POST",
      jar: adminJar,
      json: { prefix: "REL", startStatusId: customStartStatusId },
    },
  );
  expect(enableDevRes.status).toBe(200);

  // 3. Create Private project (admin-only) with a secret task.
  privateProject = await createProject(
    server,
    adminJar,
    workspaceId,
    "Executive Secret",
    "private",
  );
  const secretTask = await createTask(server, adminJar, privateProject.id, {
    title: "Classified Roadmap Secret",
    dueOn: todayIso(0),
  });
  privateTaskId = secretTask.id;

  // 4. Trigger a workspace_id IS NULL entry auth failure (sys:entry) via invalid MCP token.
  const badMcpRes = await fetch(`${server.baseURL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer invalid-release-probe-token",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(badMcpRes.status).toBe(401);

  const adminSession = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = adminSession.context;
  adminPage = adminSession.page;

  const viewerSession = await loginBrowser(browser, VIEWER_EMAIL, USER_PASSWORD);
  viewerContext = viewerSession.context;
  viewerPage = viewerSession.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await viewerContext?.close();
  await server?.close();
});

test("Stage 2 Initial Release Journey: Web create -> concurrent MCP start_task -> Board, TaskPane, List, Dashboard, Audit parity -> privacy/disable -> restore finalize & SSE resync", async () => {
  // Capture baseline after unauthenticated initial login probe (which expects 401 /api/v1/me).
  const consoleBaseline = consoleErrors.length;

  // --- Step 1: Admin creates REL-1 through the real Web UI ---
  await adminPage.locator(`[data-project-id="${devProject.id}"]`).click();
  await adminPage.click('[data-list-add]');
  await adminPage.locator("[data-create-task-form]").waitFor();
  await adminPage.fill("#prood-new-task-title", "Ship Stage 2 Initial Release");
  await adminPage.click("[data-create-task-submit]");

  const createdRow = adminPage.locator("[data-task-row]").filter({
    hasText: "Ship Stage 2 Initial Release",
  });
  await createdRow.waitFor();
  releaseTaskId = (await createdRow.getAttribute("data-task-row")) ?? "";
  expect(releaseTaskId).toMatch(/^tsk_/);
  await expect(createdRow).toContainText("REL-1");

  // Create REL-2 and soft-delete it so deleted_at filtering & counter monotonicity are proven.
  const ghostTask = await createTask(server, adminJar, devProject.id, {
    title: "Deleted Ghost Task",
    dueOn: todayIso(0),
  });
  expect(ghostTask.issueKey).toBe("REL-2");
  deletedTaskId = ghostTask.id;
  const delRes = await api(server.baseURL, `/api/v1/tasks/${deletedTaskId}?expectedVersion=1`, {
    method: "DELETE",
    jar: adminJar,
  });
  expect(delRes.status).toBe(200);

  // --- Step 2: Two concurrent MCP clients race on start_task("REL-1") ---
  const [tok1, tok2] = await Promise.all([
    issueGrantedToken(server, member1Jar),
    issueGrantedToken(server, member2Jar),
  ]);
  const [mcp1, mcp2] = await Promise.all([
    connectMcp(server.baseURL, tok1.accessToken),
    connectMcp(server.baseURL, tok2.accessToken),
  ]);

  try {
    const [r1, r2] = await Promise.allSettled([
      callMcpTool<{
        changed: boolean;
        task: TaskDto;
        branchName: string;
      }>(mcp1, "start_task", { taskRef: "REL-1", workspaceId }),
      callMcpTool<{
        changed: boolean;
        task: TaskDto;
        branchName: string;
      }>(mcp2, "start_task", { taskRef: "REL-1", workspaceId }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    // Exactly 1 winner succeeds; loser is rejected with conflict (no overwrite!).
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const win = fulfilled[0] as PromiseFulfilledResult<{
      changed: boolean;
      task: TaskDto;
      branchName: string;
    }>;
    expect(win.value.changed).toBe(true);
    expect(win.value.task.statusId).toBe(customStartStatusId);
    expect(win.value.branchName.toLowerCase()).toContain("rel-1");
    winnerUserId = win.value.task.assigneeId ?? "";
    expect([member1Id, member2Id]).toContain(winnerUserId);

    // Confirm loser never overwrote assignee or status in the database.
    const checkTaskRes = await api<{ task: TaskDto }>(
      server.baseURL,
      `/api/v1/tasks/${releaseTaskId}`,
      { jar: adminJar },
    );
    expect(checkTaskRes.status).toBe(200);
    expect(checkTaskRes.data.task.assigneeId).toBe(winnerUserId);
    expect(checkTaskRes.data.task.statusId).toBe(customStartStatusId);
  } finally {
    await mcp1.close();
    await mcp2.close();
  }

  // Record exact winning outbox event_id for Audit Log Viewer parity verification.
  const startOutboxRows = await server.db.kysely
    .selectFrom("outbox_events")
    .select(["event_id", "event_type", "actor_user_id", "channel", "outcome"])
    .where("event_type", "=", "task.started")
    .where("outcome", "=", "succeeded")
    .execute();
  expect(startOutboxRows).toHaveLength(1);
  winningStartEventId = startOutboxRows[0]!.event_id;
  expect(startOutboxRows[0]!.actor_user_id).toBe(winnerUserId);
  expect(startOutboxRows[0]!.channel).toBe("mcp");

  // --- Step 3: Verify identical task state across Board, right-fixed TaskPane, URL-filtered List, Dashboard, and Audit Viewer ---

  // 3a. Board view: REL-1 card is in the custom "In Review" column.
  await adminPage.locator('[data-nav-view="board"]').click();
  const boardCard = adminPage.locator(
    `[data-board-column="${customStartStatusId}"] [data-board-card="${releaseTaskId}"]`,
  );
  await boardCard.waitFor();
  await expect(boardCard).toContainText("REL-1");

  // 3b. Right-fixed TaskPane: click card -> opens with matching key, status, assignee.
  await boardCard.click();
  const taskPane = adminPage.locator("aside[data-task-pane]");
  await taskPane.waitFor();
  await expect(taskPane.locator('[data-task-pane-key="REL-1"]')).toBeVisible();
  await expect(taskPane.locator("[data-task-pane-status]")).toHaveValue(
    customStartStatusId,
  );
  await expect(taskPane.locator("[data-task-pane-assignee]")).toHaveValue(
    winnerUserId,
  );
  await taskPane.locator("[data-task-pane-close]").click();

  // 3c. Project Dashboard (GridStack + ECharts + drilldown to URL-filtered List).
  await adminPage.locator('[data-nav-view="dashboard"]').click();
  await adminPage.locator("[data-dashboard-root]").waitFor();
  await adminPage.locator("[data-dashboard-grid]").waitFor();
  await expect(adminPage.locator("[data-dashboard-chart] canvas")).toHaveCount(4);
  // Total tasks in Release Core must be 1 (Deleted Ghost Task & Executive Secret excluded!).
  await expect(
    adminPage.locator('[data-dashboard-kpi="total"]'),
  ).toContainText("1");

  const statusDrilldown = adminPage.locator(
    `[data-drilldown-kind="status"][data-drilldown-value="${customStartStatusId}"]`,
  );
  await expect(statusDrilldown).toHaveAttribute("data-drilldown-count", "1");
  await statusDrilldown.click();

  // 3d. URL-filtered List view matches exact expected IDs ([releaseTaskId]).
  await adminPage.locator("[data-list-toolbar]").waitFor();
  await expect
    .poll(() => new URL(adminPage.url()).searchParams.get("status"))
    .toBe(customStartStatusId);
  const filteredRows = await adminPage
    .locator("[data-task-row]")
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-task-row")));
  expect(filteredRows).toEqual([releaseTaskId]);

  // 3e. Audit Log Viewer: flush worker -> inspect real Audit Viewer UI for exact eventId parity!
  await server.flushWorker();
  await adminPage.locator("[data-sidebar-account-toggle]").click();
  await adminPage.locator('[data-nav-view="audit"]').click();
  await adminPage.locator("[data-audit-viewer]").waitFor();
  const auditRow = adminPage.locator(
    `[data-audit-event-id="${winningStartEventId}"]`,
  );
  await auditRow.waitFor();
  await expect(
    auditRow.locator('[data-audit-channel="mcp"]'),
  ).toBeVisible();
  await expect(
    auditRow.locator('[data-audit-outcome="succeeded"]'),
  ).toBeVisible();

  // Confirm sys:entry (workspace_id IS NULL) entry failure NEVER leaks into workspace audit search/export.
  const auditSearchRes = await api<{ events: Array<{ eventId: string | null; action: string }> }>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/audit/events?limit=100`,
    { jar: adminJar },
  );
  expect(auditSearchRes.status).toBe(200);
  expect(
    auditSearchRes.data.events.some((e) => e.eventId === winningStartEventId),
  ).toBe(true);
  expect(
    auditSearchRes.data.events.some((e) => e.action.includes("auth.entry")),
  ).toBe(false);

  // --- Step 4: Privacy, Role Isolation & Disabled User Verification ---
  // Viewer cannot see private project, soft-deleted task, or audit APIs.
  await viewerPage.locator(`[data-project-id="${devProject.id}"]`).click();
  await viewerPage.locator(`[data-task-row="${releaseTaskId}"]`).waitFor();
  await expect(
    viewerPage.locator(`[data-project-id="${privateProject.id}"]`),
  ).toHaveCount(0);
  await expect(
    viewerPage.locator(`[data-task-row="${deletedTaskId}"]`),
  ).toHaveCount(0);

  // Viewer search must never return private task or soft-deleted REL-2.
  const viewerSearchSecret = await api<{ items: Array<{ task: TaskDto }> }>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/tasks/search?q=Classified`,
    { jar: viewerJar },
  );
  expect(viewerSearchSecret.status).toBe(200);
  expect(viewerSearchSecret.data.items).toHaveLength(0);

  const viewerSearchDeleted = await api<{ items: Array<{ task: TaskDto }> }>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/tasks/search?q=REL-2`,
    { jar: viewerJar },
  );
  expect(viewerSearchDeleted.status).toBe(200);
  expect(viewerSearchDeleted.data.items).toHaveLength(0);

  // Viewer audit API access is strictly forbidden (403).
  const viewerAuditRes = await api(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/audit/events`,
    { jar: viewerJar },
  );
  expect(viewerAuditRes.status).toBe(403);

  // Viewer private task direct lookup returns 404 (no existence leak).
  const viewerPrivateTaskRes = await api(
    server.baseURL,
    `/api/v1/tasks/${privateTaskId}`,
    { jar: viewerJar },
  );
  expect(viewerPrivateTaskRes.status).toBe(404);

  // Disable loser member and confirm both Web session and MCP token are immediately rejected.
  const loserUserId = winnerUserId === member1Id ? member2Id : member1Id;
  const loserJar = winnerUserId === member1Id ? member2Jar : member1Jar;
  const loserTokenBeforeDisable = await issueGrantedToken(server, loserJar);

  const disableRes = await api(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/members/${loserUserId}/disable`,
    { method: "POST", jar: adminJar, json: {} },
  );
  expect(disableRes.status).toBe(200);

  const disabledWebRes = await api(server.baseURL, "/api/v1/me", {
    jar: loserJar,
  });
  expect([401, 403]).toContain(disabledWebRes.status);

  const disabledMcpRes = await fetch(`${server.baseURL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${loserTokenBeforeDisable.accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  expect([401, 403]).toContain(disabledMcpRes.status);

  // --- Step 5: Separate-environment encrypted backup/restore + live browser SSE resync ---
  // 5a. Encrypted backup -> separate DB restore + mandatory `restore finalize` -> verify schema/data & REL-3 non-collision.
  const backupDir = mkdtempSync(join(tmpdir(), "prood-e2e-restore-"));
  try {
    const key = parseBackupKeyMaterial(randomBytes(32));
    const archivePath = join(backupDir, `release-${server.driver}.bak`);

    if (server.driver === "sqlite") {
      await backupSqliteDatabase({
        sourcePath: server.sqliteFilePath!,
        outputPath: archivePath,
        encryptionKey: key,
      });
      const clonedSqlitePath = join(backupDir, "cloned.sqlite");
      await restoreSqliteDatabase({
        inputPath: archivePath,
        targetPath: clonedSqlitePath,
        decryptionKey: key,
      });
      const clonedDb = createSqliteDatabase({ filePath: clonedSqlitePath });
      try {
        const out: string[] = [];
        const code = await runJournaledRestoreCli(["restore", "finalize"], {
          source: server.db,
          db: clonedDb,
          writeLine: (l) => out.push(l),
        });
        expect(code).toBe(0);
        const restoredTaskRow = await clonedDb.kysely
          .selectFrom("tasks")
          .select(["id", "assignee_id", "status_id"])
          .where("id", "=", releaseTaskId)
          .executeTakeFirstOrThrow();
        expect(restoredTaskRow.assignee_id).toBe(winnerUserId);
        expect(restoredTaskRow.status_id).toBeNull();
        const restoredStatus = await clonedDb.uow.run(repos => repos.tasks.findById(releaseTaskId as import("@prood/domain").TaskPublicId));
        expect(restoredStatus?.statusId).toBe(customStartStatusId);
      } finally {
        await clonedDb.close();
      }
    } else {
      await exportPostgresSchemaSnapshot({
        connectionString: server.pgConnectionString!,
        schema: server.pgSchema!,
        outputPath: archivePath,
        encryptionKey: key,
      });
      const clonedSchema = `e2e_restored_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      try {
        await importPostgresSchemaSnapshot({
          connectionString: server.pgConnectionString!,
          schema: clonedSchema,
          inputPath: archivePath,
          decryptionKey: key,
        });
        const clonedDb = createPostgresDatabase({
          connectionString: server.pgConnectionString!,
          schema: clonedSchema,
        });
        try {
          const out: string[] = [];
          const code = await runJournaledRestoreCli(["restore", "finalize"], {
            source: server.db,
            db: clonedDb,
            writeLine: (l) => out.push(l),
          });
          expect(code).toBe(0);
          const restoredTaskRow = await clonedDb.kysely
            .selectFrom("tasks")
            .select(["id", "assignee_id", "status_id"])
            .where("id", "=", releaseTaskId)
            .executeTakeFirstOrThrow();
          expect(restoredTaskRow.assignee_id).toBe(winnerUserId);
          expect(restoredTaskRow.status_id).toBeNull();
          const restoredStatus = await clonedDb.uow.run(repos => repos.tasks.findById(releaseTaskId as import("@prood/domain").TaskPublicId));
          expect(restoredStatus?.statusId).toBe(customStartStatusId);
        } finally {
          await clonedDb.close();
        }
      } finally {
        await dropPostgresSchema(server.pgConnectionString!, clonedSchema);
      }
    }
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }

  // 5b. Live Chromium tab SSE continuity across `prood restore finalize`:
  // Navigate adminPage back to unfiltered List on Release Core.
  await adminPage.goto(`/?workspace=${workspaceId}&project=${devProject.id}&view=list`);
  await adminPage.locator(`[data-task-row="${releaseTaskId}"]`).waitFor();

  // Execute `prood restore finalize` (clears realtime_events & rotates epoch).
  const liveFinalizeOut: string[] = [];
  const finalizeCode = await runJournaledRestoreCli(["restore", "finalize"], {
    db: server.db,
    writeLine: (l) => liveFinalizeOut.push(l),
  });
  expect(finalizeCode).toBe(0);

  // Create REL-3 post-finalize -> zero key collision (REL-1, deleted REL-2 -> REL-3)
  // AND live open Chromium tab catches it via SSE resync without manual page reload!
  const postRestoreTask = await createTask(server, adminJar, devProject.id, {
    title: "Post-Restore Continuity Task",
  });
  expect(postRestoreTask.issueKey).toBe("REL-3");

  const postRestoreRow = adminPage.locator(
    `[data-task-row="${postRestoreTask.id}"]`,
  );
  await postRestoreRow.waitFor({ timeout: 10_000 });
  await expect(postRestoreRow).toContainText("REL-3");
  await expect(postRestoreRow).toContainText("Post-Restore Continuity Task");

  // --- Step 6: Zero CSP violations, zero page errors, zero console errors ---
  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.slice(consoleBaseline)).toEqual([]);
});
