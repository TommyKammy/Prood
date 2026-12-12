import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { ProjectDto } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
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
  await createTask(server, adminJar, project.id, { title: "Checklist Task" });
  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
});

test("Stage 5A PR 34: project edit, color/status badges, favorites & recents, clone, archive/restore, and logical delete", async () => {
  await adminPage.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await expect(adminPage.locator(`[data-project-id="${project.id}"]`)).toBeVisible();

  // Favorite toggle in sidebar
  await adminPage.locator(`[data-project-favorite-toggle="${project.id}"]`).click();
  await expect(
    adminPage.locator(`[data-sidebar-favorites] [data-favorite-item="${project.id}"]`),
  ).toBeVisible();

  // Recents populated automatically when project opens
  await expect(
    adminPage.locator(`[data-sidebar-recents] [data-recent-item="${project.id}"]`),
  ).toBeVisible();

  // Open task once so it enters Recents, close TaskPane, switch to Settings on same project,
  // then click recent task item -> must switch back to List and visibly open TaskPane.
  await adminPage.locator("[data-task-row]", { hasText: "Checklist Task" }).locator('[data-list-open-task]').click();
  await expect(adminPage.locator("[data-task-pane]")).toBeVisible();
  await expect(
    adminPage.locator("[data-sidebar-recents] [data-recent-item]", {
      hasText: "Checklist Task",
    }),
  ).toBeVisible();
  await adminPage.locator("[data-task-pane-close]").click();
  await expect(adminPage.locator("[data-task-pane]")).toHaveCount(0);

  await adminPage.locator('[data-nav-view="settings"]').click();
  await expect(adminPage.locator("[data-project-general-form]")).toBeVisible();
  await adminPage
    .locator("[data-sidebar-recents] [data-recent-item]", {
      hasText: "Checklist Task",
    })
    .click();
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

  await adminPage.locator(`[data-project-id="${clonedId}"]`).click();
  await adminPage.locator('[data-nav-view="list"]').click();
  const clonedTaskRow = adminPage.locator("[data-task-row]", { hasText: "Checklist Task" });
  const clonedTaskId = await clonedTaskRow.getAttribute("data-task-row");
  expect(clonedTaskId).toBeTruthy();
  await clonedTaskRow.locator('[data-list-open-task]').click();
  await expect(adminPage.locator("[data-task-pane]")).toBeVisible();
  await expect(
    adminPage.locator(`[data-sidebar-recents] [data-recent-item="${clonedTaskId}"]`),
  ).toBeVisible();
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

  // Cloning from Settings while an unsaved TaskPane draft exists preserves the active project and hidden draft
  await adminPage.locator('[data-nav-view="settings"]').click();
  await adminPage.locator('[data-settings-category="actions"]').click();
  await adminPage.locator("[data-proj-clone-btn]").click();
  await expect(
    adminPage.locator("[data-project-id]", { hasText: "Lifecycle Launch V2 (Copy) (Copy)" }),
  ).toBeVisible();
  await adminPage.locator('[data-nav-view="list"]').click();
  await expect(adminPage.locator("[data-task-pane-title]")).toHaveValue(
    "Unsaved Cloned Draft",
  );
  await expect(
    adminPage.locator('[data-task-pane-dirty-bar][data-dirty="true"]'),
  ).toBeVisible();

  // Deleting the task removes it from cached sidebar Recents immediately
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.locator("[data-task-pane-delete]").click();
  await adminPage.locator("[data-task-pane-delete-confirm]").click();
  await expect(
    adminPage.locator(`[data-sidebar-recents] [data-recent-item="${clonedTaskId}"]`),
  ).toHaveCount(0);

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
