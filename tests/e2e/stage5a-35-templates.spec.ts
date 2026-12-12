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
  await page.exposeBinding("__proodPr35Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr35Csp?: (m: string) => void }
      ).__proodPr35Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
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
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  return { context, page };
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(
    server,
    adminJar,
    "PR35 E2E Workspace",
    `pr35-e2e-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Source Template Project",
    "workspace",
  );
  await createTask(server, adminJar, project.id, {
    title: "Baseline Template Task",
  });
  const loginRes = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = loginRes.context;
  adminPage = loginRes.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("creates and applies Task & Project Templates via Settings, List view, and New Project dialog", async () => {
  // 1. Open Settings -> create a Task Template
  await adminPage.click('[data-nav-view="settings"]');
  await adminPage.locator('[data-settings-category="templates"]').click();
  await adminPage.locator("[data-task-template-form]").waitFor();
  await adminPage.fill("[data-task-template-name-input]", "Daily Standup Prep");
  await adminPage.fill("[data-task-template-title-input]", "Share blocker summary");
  await adminPage.click("[data-task-template-submit]");
  await adminPage.locator("[data-task-template-item]").first().waitFor();

  // 2. Switch to List -> apply Task Template -> verify created task appears
  await adminPage.click('[data-nav-view="list"]');
  await adminPage.click('[data-list-add]');
  await adminPage.locator("[data-apply-task-template-btn]").waitFor();
  await adminPage.click("[data-apply-task-template-btn]");
  await expect(
    adminPage.locator('[data-task-row]').filter({ hasText: "Share blocker summary" }),
  ).toBeVisible();

  // 3. Return to Settings -> save active project as a Project Template
  await adminPage.click('[data-nav-view="settings"]');
  await adminPage.locator('[data-settings-category="templates"]').click();
  await adminPage.locator("[data-project-template-form]").waitFor();
  await adminPage.fill("[data-project-template-name-input]", "Standard Delivery Template");
  await adminPage.click("[data-project-template-submit]");
  await adminPage.locator("[data-project-template-item]").first().waitFor();

  // 4. Open New Project dialog -> select saved Project Template -> create project -> verify template tasks arrive
  await adminPage.click("[data-toggle-new-project]");
  await expect(adminPage.locator("[data-new-project-dialog]")).toBeVisible();
  await adminPage.locator("[data-new-project-template]").waitFor();
  const optionValue = await adminPage
    .locator("[data-new-project-template] option", {
      hasText: "Standard Delivery Template",
    })
    .getAttribute("value");
  expect(optionValue).toBeTruthy();
  await adminPage.selectOption("[data-new-project-template]", optionValue!);
  await adminPage.fill("[data-new-project-name]", "Spawned From Template");
  await adminPage.click("[data-new-project-submit]");
  await expect(adminPage.locator("[data-new-project-dialog]")).toBeHidden();

  await adminPage.locator('[data-nav-view="list"]').waitFor();
  await expect(
    adminPage.locator('[data-task-row]').filter({ hasText: "Baseline Template Task" }),
  ).toBeVisible();
  await expect(
    adminPage.locator('[data-task-row]').filter({ hasText: "Share blocker summary" }),
  ).toBeVisible();
});
