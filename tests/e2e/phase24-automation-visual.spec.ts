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
  await page.locator('[data-testid="task-pane-automation"]').waitFor();
  await page.click('[data-testid="task-pane-automation"] summary');
  await expect(page.locator('[data-testid="task-pane-automation-studio-link"]')).toBeVisible();

  expect(pageErrors).toEqual([]);
  await ctx.close();
});
