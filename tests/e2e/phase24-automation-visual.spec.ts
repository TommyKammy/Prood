import { expect, test } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let workspaceId: string;

test.beforeAll(async () => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, adminJar, "Phase 24 WS", "phase24-ws");
  workspaceId = ws.id;
});

test.afterAll(async () => {
  await server?.close();
});

test("uses template gallery, keyboard-reordered cards, dry-run diff, pause/resume, duplicate, and task pane history (UX-168..178)", async ({
  browser,
}) => {
  const project = await createProject(server, adminJar, workspaceId, "Ops P24");
  const secRes = await api<{ section: { id: string } }>(
    server.baseURL,
    `/api/v1/projects/${project.id}/sections`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Review Sec" },
    },
  );
  expect(secRes.status).toBe(201);
  const sectionId = secRes.data.section.id;

  const task = await createTask(server, adminJar, project.id, {
    title: "Visual Flow Task",
    statusId: project.statuses[0]!.id,
    dueOn: "2026-12-19",
  });

  const ctx = await browser.newContext({ baseURL: server.baseURL });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.goto("/");
  await page.locator("[data-login-form]").waitFor();
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click('[data-login-form] button[type="submit"]');
  await page.locator('[data-nav-view="list"]').waitFor();

  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=automation`);
  await page.locator('[data-testid="automation-studio"]').waitFor();

  // UX-170: Template gallery opens & applies a template
  await page.click('[data-testid="automation-template-gallery"] summary');
  await expect(page.locator('[data-testid="automation-template-apply-due-approaching-risk"]')).toBeVisible();
  await page.click('[data-testid="automation-template-apply-due-approaching-risk"]');
  await expect(page.locator('[data-testid="automation-schedule-panel"]')).toBeVisible();

  // UX-168: Add move_section & notify_user and reorder via keyboard button
  await page.click('[data-testid="automation-add-move-section"]');
  await page.selectOption('[data-testid="automation-compound-section-1"]', sectionId);
  await expect(page.locator('[data-testid="automation-compound-item-1"]')).toBeVisible();
  await page.click('[data-testid="automation-compound-up-1"]');
  await expect(page.locator('[data-testid="automation-compound-section-0"]')).toBeVisible();

  // UX-169 & UX-178: Live branch flow card & Draflow inspector
  await expect(page.locator('[data-testid="automation-branch-flow"]')).toBeVisible();
  await page.click('[data-testid="automation-draflow-inspector"] summary');
  await expect(page.locator('[data-testid="automation-draflow-inspector"]')).toContainText("strict");

  // UX-174: Dry-run shows semantic diff table
  await page.click('[data-testid="automation-btn-preview"]');
  await page.locator('[data-testid="automation-dry-run-diff"]').waitFor();
  await expect(page.locator('[data-testid="automation-dry-run-diff"]')).toContainText("sectionId");

  // Publish -> Pause -> Resume -> Duplicate (UX-171)
  await page.click('[data-testid="automation-btn-publish"]');
  await expect(page.locator('[data-testid="automation-status"]')).toContainText("tpl_due_approaching_risk");
  await page.click('[data-testid="automation-btn-stop"]');
  await page.locator('[data-testid="automation-btn-resume"]').waitFor();
  await page.click('[data-testid="automation-btn-resume"]');
  await expect(page.locator('[data-testid="automation-status"]')).toContainText("tpl_due_approaching_risk");
  await page.click('[data-testid="automation-btn-duplicate"]');
  await expect(page.locator('[data-testid="automation-rule-name"]')).toHaveValue(/copy/);

  // Codex P2 4987968219: Wildcard due.approaching rule preserves omitted dueTriggerKind on round trip
  const meRes = await api<{ user: { id: string } }>(
    server.baseURL,
    "/api/v1/me",
    { jar: adminJar },
  );
  expect(meRes.status).toBe(200);
  const adminUserId = meRes.data.user.id;
  const wildcardDef = {
    when: "due.approaching",
    apply: true,
    action: { field: "statusId", value: project.statuses[0]!.id },
  };
  const wildcardPub = await api(
    server.baseURL,
    `/api/v1/projects/${project.id}/automation/wildcard_due`,
    {
      method: "POST",
      jar: adminJar,
      json: { op: "publish", revision: 0, delegate: adminUserId, definition: wildcardDef },
    },
  );
  expect(wildcardPub.status).toBe(200);

  // Codex P2 4987968213: Existing due_today schedule must not be duplicated when enabling remaining triggers
  const partialSched = await api(
    server.baseURL,
    `/api/v1/projects/${project.id}/schedules`,
    {
      method: "POST",
      jar: adminJar,
      json: {
        name: "Existing Today Reminder",
        kind: "due_reminder",
        enabled: true,
        misfirePolicy: "fire_once",
        config: { kind: "due_reminder", triggerKinds: ["due_today"] },
      },
    },
  );
  expect(partialSched.status).toBe(201);

  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=automation`);
  await page.locator('[data-testid="automation-studio"]').waitFor();
  await page.click('[data-testid="automation-rule-item-wildcard_due"]');
  await expect(page.locator('[data-testid="automation-trigger-due-kind"]')).toHaveValue("");
  await expect(page.locator('[data-testid="automation-enable-due-schedule"]')).toBeVisible();

  const schedCreateResPromise = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/v1/projects/${project.id}/schedules`) &&
      res.request().method() === "POST",
  );
  await page.click('[data-testid="automation-enable-due-schedule"]');
  const schedCreateRes = await schedCreateResPromise;
  const schedBody = schedCreateRes.request().postDataJSON() as {
    config?: { triggerKinds?: string[] };
  };
  expect(schedBody.config?.triggerKinds).toEqual(["due_before_1h", "due_overdue"]);
  expect(schedCreateRes.status()).toBe(201);
  const listJobsRes = await api<{
    jobs: Array<{ id: string; name: string; version: number }>;
  }>(server.baseURL, `/api/v1/projects/${project.id}/schedules`, {
    jar: adminJar,
  });
  expect(listJobsRes.status).toBe(200);
  const createdJob = listJobsRes.data.jobs.find(
    (j) => j.name === "Due date automation reminders",
  );
  expect(createdJob).toBeTruthy();

  // Codex P2 4988056011: Re-enable disabled "Due date automation reminders" via PATCH instead of POST 409
  const disableRes = await api(
    server.baseURL,
    `/api/v1/projects/${project.id}/schedules/${createdJob!.id}`,
    {
      method: "PATCH",
      jar: adminJar,
      json: { expectedVersion: createdJob!.version, enabled: false },
    },
  );
  expect(disableRes.status).toBe(200);
  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=automation`);
  await page.locator('[data-testid="automation-studio"]').waitFor();
  await page.click('[data-testid="automation-rule-item-wildcard_due"]');
  const patchResPromise = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/v1/projects/${project.id}/schedules/${createdJob!.id}`) &&
      res.request().method() === "PATCH",
  );
  await page.click('[data-testid="automation-enable-due-schedule"]');
  const patchRes = await patchResPromise;
  expect(patchRes.status()).toBe(200);
  const patchBody = patchRes.request().postDataJSON() as {
    enabled?: boolean;
    config?: { triggerKinds?: string[] };
  };
  expect(patchBody.enabled).toBe(true);
  expect(patchBody.config?.triggerKinds).toEqual(["due_before_1h", "due_overdue"]);

  // Narrow viewport sanity check (375px)
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator('[data-testid="automation-studio"]')).toBeVisible();

  // UX-177: Open task pane and verify automation history loads on first open (Codex P2 4987891370)
  await page.setViewportSize({ width: 1280, height: 800 });
  const historyResPromise = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/v1/projects/${project.id}/automation/_`) &&
      res.request().method() === "POST" &&
      (res.request().postData() ?? "").includes('"op":"history"'),
  );
  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list&task=${task.id}`);
  await historyResPromise;
  await page.locator("[data-pane-group=related] > summary").click();
  await page.locator('[data-testid="task-pane-automation"]').waitFor();
  await page.click('[data-testid="task-pane-automation"] summary');
  await expect(page.locator('[data-testid="task-pane-automation-studio-link"]')).toBeVisible();

  expect(pageErrors).toEqual([]);
  await ctx.close();
});
