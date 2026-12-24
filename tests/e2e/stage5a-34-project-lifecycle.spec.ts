import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { ProjectDto, UserRecentListResponse } from "@prood/contracts";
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
let workspaceId = "";
let project: ProjectDto;
let taskId: string;
let adminContext: BrowserContext;
let adminPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr34Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr34Csp?: (m: string) => void }
      ).__proodPr34Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text() + " " + msg.location().url);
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

async function favoriteTask(targetId: string): Promise<void> {
  const result = await api(server.baseURL, `/api/v1/workspaces/${workspaceId}/me/favorites`, {
    method: "PUT",
    jar: adminJar,
    json: { targetType: "task", targetId },
  });
  expect(result.status).toBe(200);
}

async function recentIds(): Promise<string[]> {
  const result = await api<UserRecentListResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/me/recents`,
    { jar: adminJar },
  );
  expect(result.status).toBe(200);
  return result.data.recents.map((entry) => entry.targetId);
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(
    server,
    adminJar,
    "Stage5A PR34 WS",
    `s5a-34-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Lifecycle Launch",
    "workspace",
  );
  taskId = (await createTask(server, adminJar, project.id, { title: "Checklist Task" })).id;
  await favoriteTask(taskId);
  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
});

test("Stage 5A PR 34: project edit, color/status badges, favorites & recents, clone, archive/restore, and logical delete", async () => {
  const fieldSettingsRequests: string[] = [];
  adminPage.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/custom-fields") && url.searchParams.get("includeDeleted") === "1") {
      fieldSettingsRequests.push(url.pathname);
    }
  });
  await adminPage.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await expect(adminPage.locator(`[data-project-id="${project.id}"]`)).toBeVisible();

  // Existing task favorites remain accessible but do not populate the project favorites list.
  const favoriteTaskButton = adminPage.locator(
    `[data-sidebar-task-favorites] [data-favorite-item="${taskId}"]`,
  );
  await expect(favoriteTaskButton).toHaveCount(1);
  await expect(adminPage.locator("[data-sidebar-favorites]")).toHaveCount(0);
  const star = adminPage.locator(`[data-project-favorite-toggle="${project.id}"]`);
  const favorite = adminPage.locator(
    `[data-sidebar-favorites] [data-favorite-item="${project.id}"]`,
  );
  await star.click();
  await expect(favorite).toBeVisible();
  await expect(star).toHaveAttribute("aria-pressed", "true");
  const group = adminPage.locator('[data-sidebar-section-toggle="favorites"]');
  await group.click();
  await expect(favorite).toBeHidden();
  await group.press("Enter");
  await expect(favorite).toBeVisible();
  await star.click();
  await expect(adminPage.locator("[data-sidebar-favorites]")).toHaveCount(0);
  await star.click();
  await expect(favorite).toBeVisible();
  await adminPage.reload();
  await expect(favorite).toBeVisible();
  await adminPage.locator("[data-sidebar-toggle]").click();
  const railFavorites = adminPage.locator('[data-sidebar-rail-open="favorites"]');
  await railFavorites.click();
  await expect(favorite).toBeVisible();
  await favorite.click();
  await expect(railFavorites).toHaveAttribute("aria-expanded", "false");
  await adminPage.locator("[data-sidebar-toggle]").click();
  await expect(favorite).toBeVisible();

  // The history API still receives opens, but the sidebar never shows them.
  await expect.poll(recentIds).toContain(project.id);
  await adminPage.locator("[data-task-row]", { hasText: "Checklist Task" }).locator('[data-list-open-task]').click();
  await expect(adminPage.locator("[data-task-pane]")).toBeVisible();
  await expect.poll(recentIds).toContain(taskId);
  await expect(adminPage.locator("[data-sidebar-recents], [data-recent-item]")).toHaveCount(0);
  await adminPage.locator("[data-task-pane-close]").click();
  await expect(adminPage.locator("[data-task-pane]")).toHaveCount(0);

  await adminPage.locator('[data-nav-view="settings"]').click();
  await expect(adminPage.locator("[data-project-general-form]")).toBeVisible();
  // Opening a task favorite from Settings must switch to List and restore the pane.
  if (!(await favoriteTaskButton.isVisible())) {
    await adminPage.locator('[data-sidebar-section-toggle="tasks"]').click();
  }
  await favoriteTaskButton.click();
  await expect(adminPage.locator("[data-task-pane]")).toBeVisible();
  await expect(adminPage.locator("[data-task-pane-title]")).toHaveValue("Checklist Task");
  await adminPage.locator("[data-task-pane-close]").click();

  // Open Settings -> update project name, color, and health status
  await adminPage.locator('[data-nav-view="settings"]').click();
  await expect(adminPage.locator("[data-project-general-form]")).toBeVisible();
  const name = adminPage.locator("[data-proj-edit-name]");
  const originalName = await name.inputValue();
  await name.fill("Unsaved project");
  await adminPage.locator('[data-proj-edit-color="rose"]').check();
  await adminPage.locator('[data-settings-category="profile"]').click();
  await expect(adminPage.locator("[data-proj-edit-save]")).toBeHidden();
  await adminPage.locator('[data-settings-category="general"]').click();
  await expect(name).toHaveValue("Unsaved project");
  await expect(adminPage.locator('[data-proj-edit-color="rose"]')).toBeChecked();
  await adminPage.locator("[data-proj-edit-discard]").click();
  await expect(name).toHaveValue(originalName);
  await expect(adminPage.locator('[data-proj-edit-color="rose"]')).not.toBeChecked();
  await name.fill("Lifecycle Launch V2");
  await adminPage.locator('[data-proj-edit-color="emerald"]').check();
  await adminPage.locator("[data-proj-edit-status]").selectOption("on_track");
  await adminPage.locator("[data-proj-edit-save]").click();

  await expect(
    adminPage.locator(`[data-project-id="${project.id}"] [data-project-color="emerald"]`),
  ).toBeVisible();
  await expect(
    adminPage.locator(`[data-project-id="${project.id}"]`),
  ).toContainText("Lifecycle Launch V2");

  // Switch back to List and verify header badge persists across reload
  await adminPage.locator('[data-nav-view="list"]').click();
  await expect(
    adminPage.locator('[data-project-status-badge][data-project-status="on_track"]'),
  ).toBeVisible();
  await adminPage.reload();
  await expect(
    adminPage.locator('[data-project-status-badge][data-project-status="on_track"]'),
  ).toBeVisible();

  // Activate a source-project status filter, then clone with tasks from Settings
  // and verify cloned tasks still appear in List (source status filter must be reset).
  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.click("[data-filter-add]");
  await adminPage.click('[data-filter-choice="status"]');
  const firstStatusFilterVal = await adminPage
    .locator('[data-task-filter="status"] option')
    .nth(1)
    .getAttribute("value");
  expect(firstStatusFilterVal).toBeTruthy();
  await adminPage.locator('[data-task-filter="status"]').selectOption(firstStatusFilterVal!);
  await adminPage.click('[data-list-apply]');
  await expect(adminPage.locator("[data-task-row]", { hasText: "Checklist Task" })).toBeVisible();

  // Clone project with tasks
  await adminPage.locator('[data-nav-view="settings"]').click();
  await adminPage.locator('[data-settings-category="actions"]').click();
  await adminPage.locator("[data-proj-clone-include-tasks]").check();
  await adminPage.locator("[data-proj-clone-btn]").click();
  const clonedBtn = adminPage.locator("[data-project-id]", {
    hasText: "Lifecycle Launch V2 (Copy)",
  });
  await expect(clonedBtn).toBeVisible();
  const clonedId = (await clonedBtn.getAttribute("data-project-id"))!;

  // Switch to List on cloned project -> copied task is visible and source status filter reset
  await adminPage.locator('[data-nav-view="list"]').click();
  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.click("[data-filter-add]");
  await adminPage.click('[data-filter-choice="status"]');
  await expect(adminPage.locator('[data-task-filter="status"]')).toHaveValue("");
  await expect(adminPage.locator("[data-task-row]", { hasText: "Checklist Task" })).toBeVisible();

  // Archive original project, open copied task on cloned project with unsaved edits,
  // then restore original project from sidebar -> unsaved TaskPane draft must be preserved!
  await adminPage.locator(`[data-project-id="${project.id}"]`).click();
  await adminPage.locator('[data-nav-view="settings"]').click();
  await expect(adminPage.locator("[data-proj-edit-name]")).toHaveValue("Lifecycle Launch V2");
  await adminPage.locator('[data-settings-category="actions"]').click();
  await adminPage.locator("[data-proj-archive-btn]").click();
  await expect(adminPage.locator(`[data-project-id="${project.id}"]`)).toHaveCount(0);
  // No field settings were opened. Even a successful request can race with archive.
  expect(fieldSettingsRequests).toHaveLength(0);

  await adminPage.locator(`[data-project-id="${clonedId}"]`).click();
  await adminPage.locator('[data-nav-view="list"]').click();
  const clonedTaskRow = adminPage.locator("[data-task-row]", { hasText: "Checklist Task" });
  const clonedTaskId = await clonedTaskRow.getAttribute("data-task-row");
  expect(clonedTaskId).toBeTruthy();
  await favoriteTask(clonedTaskId!);
  await adminPage.reload();
  const clonedFavorite = adminPage.locator(
    `[data-sidebar-task-favorites] [data-favorite-item="${clonedTaskId}"]`,
  );
  await expect(clonedFavorite).toBeVisible();
  await clonedTaskRow.locator('[data-list-open-task]').click();
  await expect(adminPage.locator("[data-task-pane]")).toBeVisible();
  await expect.poll(recentIds).toContain(clonedTaskId);
  await adminPage.locator("[data-task-pane-more]").click();
  await adminPage.locator("[data-task-pane-more-compare]").click();
  // An invalid completion timestamp keeps edits local while permissions or projects change.
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.locator("[data-task-pane-completed-at]").fill("invalid");
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.locator("[data-task-pane-title]").fill("Unsaved Cloned Draft");
  await expect(
    adminPage.locator('[data-task-pane-dirty-bar][data-dirty="true"]'),
  ).toBeVisible();

  await adminPage.locator("[data-toggle-archived-projects]").click();
  await expect(adminPage.locator(`[data-archived-project-id="${project.id}"]`)).toBeVisible();
  await adminPage.locator(`[data-restore-project="${project.id}"]`).click();
  await expect(adminPage.locator(`[data-project-id="${project.id}"]`)).toBeVisible();
  await expect(adminPage.locator("[data-task-pane-title]")).toHaveValue(
    "Unsaved Cloned Draft",
  );
  await expect(
    adminPage.locator('[data-task-pane-dirty-bar][data-dirty="true"]'),
  ).toBeVisible();

  // A default without a task pane must not strand the hidden draft in Settings.
  await adminPage.locator('[data-tab-options="dashboard"]').click();
  const savedDefault = adminPage.waitForResponse(response =>
    response.url().endsWith("/views/settings") && response.request().method() === "PUT");
  await adminPage.locator('[data-default-view-tab="dashboard"]').click();
  const result = await savedDefault;
  expect(result.status()).toBe(200);
  await expect(adminPage.locator("[data-tab-revision]")).toHaveAttribute(
    "data-tab-revision", (await result.json()).settings.revision,
  );
  await expect(adminPage.locator('[data-tab-key="dashboard"] [data-view-tab-default-badge]')).toBeVisible();
  await adminPage.locator('[data-nav-view="settings"]').click();
  await expect(adminPage.locator("[data-task-pane]")).toBeHidden();
  await adminPage.locator('[data-settings-category="actions"]').click();
  await adminPage.locator("[data-proj-clone-btn]").click();
  await expect(
    adminPage.locator("[data-project-id]", { hasText: "Lifecycle Launch V2 (Copy) (Copy)" }),
  ).toBeVisible();
  // Leaving for another project stays blocked. Returning to the same project
  // reveals the original task, preserving both the draft and its save controls.
  await adminPage.locator(`[data-project-id="${project.id}"]`).click();
  await expect(adminPage.locator("[data-live-region]")).toContainText(
    "Save or discard task changes before continuing.",
  );
  await expect(adminPage.locator(".prood-settings-stack")).toBeVisible();
  await expect(adminPage.locator('[data-nav-view="list"]')).toHaveAttribute("data-project-id", clonedId);
  await adminPage.locator('[data-nav-view="list"]').click();
  await expect(adminPage.locator('[data-builtin-view-tab="list"]')).toHaveAttribute("aria-selected", "true");
  await expect(adminPage).toHaveURL(url => url.searchParams.get("project") === clonedId &&
    url.searchParams.get("task") === clonedTaskId);
  await expect(adminPage.locator("[data-task-pane-title]")).toHaveValue(
    "Unsaved Cloned Draft",
  );
  await expect(
    adminPage.locator('[data-task-pane-dirty-bar][data-dirty="true"]'),
  ).toBeVisible();

  // Deleting the task removes its favorite and history entry.
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.locator("[data-task-pane-delete]").click();
  await adminPage.locator("[data-task-pane-delete-confirm]").click();
  await expect(clonedFavorite).toHaveCount(0);
  await expect.poll(recentIds).not.toContain(clonedTaskId);

  // Logically delete the cloned project via 2-step confirmation
  await adminPage.locator(`[data-project-id="${clonedId}"]`).click();
  await adminPage.locator('[data-nav-view="settings"]').click();
  await expect(adminPage.locator("[data-proj-edit-name]")).toHaveValue(
    "Lifecycle Launch V2 (Copy)",
  );
  await adminPage.locator('[data-settings-category="actions"]').click();
  await adminPage.locator("[data-proj-delete-btn]").click();
  await adminPage.locator("[data-proj-delete-confirm]").click();
  await expect(adminPage.locator(`[data-project-id="${clonedId}"]`)).toHaveCount(0);

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  const unexpectedConsoleErrors = consoleErrors.filter(
    (entry) => !/401 \(Unauthorized\)/.test(entry),
  );
  expect(unexpectedConsoleErrors).toEqual([]);
});
