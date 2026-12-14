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
  await page.exposeBinding("__proodPr38Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr38Csp?: (m: string) => void }
      ).__proodPr38Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
  const context = await browser.newContext({
    baseURL: server.baseURL,
  });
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
    "Stage5B PR38 WS",
    `s5b-38-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Custom Fields Project",
    "workspace",
  );
  await createTask(server, adminJar, project.id, {
    title: "Alpha Custom Task",
  });
  await createTask(server, adminJar, project.id, {
    title: "Beta Unset Task",
  });

  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
});

test("create custom field in Settings, edit value in Task Pane, filter & persist across reload", async () => {
  cspViolations.length = 0;
  pageErrors.length = 0;
  consoleErrors.length = 0;

  await adminPage.goto(`/?workspace=${workspaceId}&project=${project.id}&view=settings`);
  await adminPage.locator('[data-settings-category="fields"]').click();
  await adminPage.locator("[data-settings-custom-fields]").waitFor();
  await adminPage.locator("[data-cf-empty]").waitFor();

  await adminPage.fill("[data-cf-name]", "Priority Tier");
  await adminPage.locator('[data-settings-category="general"]').click();
  await adminPage.locator('[data-settings-category="fields"]').click();
  await expect(adminPage.locator("[data-cf-name]")).toHaveValue("Priority Tier");
  await adminPage.selectOption("[data-cf-type]", "single_select");
  await adminPage.fill("[data-cf-options]", "P0, P1, P2");
  await adminPage.click("[data-cf-create-btn]");

  const defRow = adminPage.locator("[data-cf-def-row]").first();
  await defRow.waitFor();
  await expect(defRow).toContainText("Priority Tier");
  const fieldId = await defRow.getAttribute("data-cf-def-row");
  expect(fieldId).toMatch(/^cfd_/);

  await adminPage.click('[data-nav-view="list"]');
  await adminPage.locator('[data-list-toolbar]').waitFor();

  await adminPage.locator("[data-task-row]", { hasText: "Alpha Custom Task" }).locator("[data-list-open-task]").click();
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.locator("[data-task-pane-custom-fields]").waitFor();

  const cfInput = adminPage.locator(`[data-task-cf-input="${fieldId}"]`);
  await cfInput.waitFor();
  const options = await cfInput.locator("option").allTextContents();
  expect(options).toContain("P0");
  await cfInput.selectOption({ label: "P0" });
  await adminPage.click("[data-task-cf-save]");
  await adminPage.getByText("Custom fields saved.").waitFor();

  await adminPage.locator(`[data-task-cf-badge="${fieldId}"]`).waitFor();
  await expect(
    adminPage.locator(`[data-task-cf-badge="${fieldId}"]`).first(),
  ).toContainText("Priority Tier: P0");

  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.click("[data-filter-add]");
  await adminPage.click('[data-filter-choice="cf"]');
  await adminPage.selectOption("[data-filter-cf-field]", fieldId!);
  await adminPage.fill("[data-filter-cf-value]", "P0");
  await adminPage.click('[data-list-apply]');

  await expect(adminPage.locator("[data-task-row]")).toHaveCount(1);
  await expect(adminPage.locator("[data-task-row]").first()).toContainText(
    "Alpha Custom Task",
  );

  await adminPage.reload();
  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.locator("[data-filter-chips]").waitFor();
  await expect(adminPage.locator("[data-task-row]")).toHaveCount(1);
  await expect(adminPage.locator("[data-task-row]").first()).toContainText(
    "Alpha Custom Task",
  );
  await expect(
    adminPage.locator(`[data-task-cf-badge="${fieldId}"]`).first(),
  ).toContainText("Priority Tier: P0");

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
