import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { addDaysToIsoDate } from "@prood/domain";
import type { ProjectDto, WorkspaceWorkloadResponse } from "@prood/contracts";
import {
  api,
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
  USER_PASSWORD,
  VIEWER_EMAIL,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let adminUserId = "";
let workspaceId = "";
let projectA: ProjectDto;
let projectB: ProjectDto;
let adminContext: BrowserContext;
let adminPage: Page;
let viewerContext: BrowserContext;
let viewerPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr39Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr39Csp?: (m: string) => void }
      ).__proodPr39Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
  const meRes = await fetch(`${server.baseURL}/api/v1/me`, {
    headers: { cookie: adminJar.toHeader() },
  });
  const meJson = (await meRes.json()) as { user: { id: string } };
  adminUserId = meJson.user.id;

  const ws = await createWorkspace(
    server,
    adminJar,
    "Stage5B PR39 WS",
    `s5b-39-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;

  await inviteUser(
    server,
    adminJar,
    workspaceId,
    VIEWER_EMAIL,
    "viewer",
  );

  projectA = await createProject(
    server,
    adminJar,
    workspaceId,
    "Platform Core",
    "workspace",
  );
  projectB = await createProject(
    server,
    adminJar,
    workspaceId,
    "Growth UI",
    "workspace",
  );

  const { data: { asOfDate } } = await api<WorkspaceWorkloadResponse>(
    server.baseURL, `/api/v1/workspaces/${workspaceId}/workload`, { jar: adminJar },
  );
  // Assign 3 open tasks across the 2 projects to Admin
  await createTask(server, adminJar, projectA.id, {
    title: "Core API Hardening",
    assigneeId: adminUserId,
    dueOn: asOfDate,
  });
  await createTask(server, adminJar, projectA.id, {
    title: "Schema Migration Audit",
    assigneeId: adminUserId,
    dueOn: asOfDate,
  });
  await createTask(server, adminJar, projectB.id, {
    title: "Portfolio Rollup Table",
    assigneeId: adminUserId,
    dueOn: asOfDate,
  });

  await createTask(server, adminJar, projectA.id, {
    title: "Future work",
    assigneeId: adminUserId,
    dueOn: addDaysToIsoDate(asOfDate, 7),
  });
  await createTask(server, adminJar, projectA.id, {
    title: "Unscheduled",
    assigneeId: adminUserId,
  });

  await createTask(server, adminJar, projectA.id, { title: "Needs owner", dueOn: asOfDate });
  await createTask(server, adminJar, projectA.id, {
    title: "Older work", dueOn: addDaysToIsoDate(asOfDate, -7), assigneeId: adminUserId,
  });

  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
  const v = await loginBrowser(browser, VIEWER_EMAIL, USER_PASSWORD);
  viewerContext = v.context;
  viewerPage = v.page;
});

test.afterAll(async () => {
  await viewerContext?.close();
  await adminContext?.close();
  await server?.close();
});

test("create portfolio across projects, drill down, edit capacity to trigger overload, persist across reload, and enforce viewer read-only", async () => {
  cspViolations.length = 0;
  pageErrors.length = 0;
  consoleErrors.length = 0;

  await adminPage.click('[data-nav-view="portfolios"]');
  await adminPage.locator('[data-testid="portfolios-view"]').waitFor();

  // Create portfolio spanning both projects
  await adminPage.click('[data-testid="portfolio-new-btn"]');
  await adminPage.locator('[data-testid="portfolio-create-form"]').waitFor();
  await adminPage.fill("#prood-portfolio-name-input", "Q4 Delivery");
  await adminPage.fill("#prood-portfolio-desc-input", "Executive cross-project stream");
  await adminPage
    .locator('[data-testid="portfolio-create-form"] label')
    .filter({ hasText: "Platform Core" })
    .locator('input[type="checkbox"]')
    .check();
  await adminPage
    .locator('[data-testid="portfolio-create-form"] label')
    .filter({ hasText: "Growth UI" })
    .locator('input[type="checkbox"]')
    .check();
  await adminPage
    .locator('[data-testid="portfolio-create-form"] button[type="submit"]')
    .click();

  const rollupTable = adminPage.locator('[data-testid="portfolio-rollup-table"]');
  await rollupTable.waitFor();
  await expect(rollupTable).toContainText("Platform Core");
  await expect(rollupTable).toContainText("Growth UI");

  // Project drill-down opens Growth UI task list
  await rollupTable
    .locator(".prood-portfolios-project-link", { hasText: "Growth UI" })
    .click();
  await expect(adminPage.locator("[data-task-row]").first()).toContainText(
    "Portfolio Rollup Table",
  );

  // Navigate back to Portfolios -> Workload & Capacity tab
  await adminPage.click('[data-nav-view="portfolios"]');
  await adminPage.click('[data-testid="portfolios-tab-workload"]');
  const workloadTable = adminPage.locator('[data-testid="workload-members-table"]');
  await workloadTable.waitFor();

  await expect(adminPage.getByTestId("portfolio-new-btn")).toHaveCount(0);
  for (const [group, title] of [["unassigned", "Needs owner"], ["previous", "Older work"]] as const) {
    const metric = adminPage.locator(`[data-workload-group="${group}"]`);
    await metric.click();
    await expect(adminPage.getByTestId("workload-detail").locator("li")).toHaveCount(1);
    await expect(adminPage.getByTestId("workload-detail")).toContainText(title);
    await adminPage.click("#workload-detail-close");
    await expect(metric).toBeFocused();
  }
  await adminPage.click("#workload-period-next_week");
  await adminPage.reload();
  await expect(adminPage.locator("#workload-period-next_week")).toHaveAttribute("aria-pressed", "true");
  await adminPage.click("#workload-period-none");
  await adminPage.goBack();
  await expect(adminPage.locator("#workload-period-next_week")).toHaveAttribute("aria-pressed", "true");
  await adminPage.click("#workload-period-this_week");
  await workloadTable.waitFor();
  for (const width of [320, 375, 430]) {
    await adminPage.setViewportSize({ width, height: 812 });
    await expect.poll(() => workloadTable.evaluate(table => table.scrollWidth <= table.parentElement!.clientWidth)).toBe(true);
  }
  await adminPage.setViewportSize({ width: 1440, height: 900 });

  // Lower Admin weekly task cap from 10 -> 2 to trigger Overloaded badge (3 assigned open tasks)
  const capEditor = adminPage.locator(`[data-capacity-user="${adminUserId}"]`);
  await capEditor.waitFor();
  await capEditor.locator("input").first().fill("2");
  await capEditor.locator("button").click();
  await adminPage.getByText("Capacity saved.").waitFor();
  await expect(
    adminPage.locator(`[data-member-id="${adminUserId}"]`),
  ).toContainText("Overloaded");

  // Reload page & return to Workload tab -> capacity & overload state persisted
  await adminPage.reload();
  await adminPage.locator('[data-nav-view="portfolios"]').waitFor();
  await adminPage.click('[data-nav-view="portfolios"]');
  await adminPage.click('[data-testid="portfolios-tab-workload"]');
  await adminPage.locator(`[data-member-id="${adminUserId}"]`).waitFor();
  await expect(
    adminPage.locator(`[data-member-id="${adminUserId}"]`),
  ).toContainText("Overloaded");

  const openTasks = adminPage.locator(`[data-workload-member="${adminUserId}"]`);
  await expect(adminPage.locator("#workload-period-this_week")).toHaveAttribute("aria-pressed", "true");
  await expect(openTasks).toHaveText("3 tasks");
  await openTasks.click();
  const detail = adminPage.getByTestId("workload-detail");
  await expect(detail.locator("li")).toHaveCount(3);
  await expect(detail).not.toContainText("Future work");
  await detail.getByRole("button", { name: "Core API Hardening" }).click();
  await expect(adminPage.locator("[data-task-pane-title]")).toBeVisible();
  await expect(adminPage.locator("[data-task-pane-title]")).toHaveValue("Core API Hardening");
  await adminPage.click("[data-task-pane-close]");
  await adminPage.click("#workload-period-next_week");
  await expect(detail.locator("li")).toHaveCount(1);
  await expect(detail).toContainText("Future work");
  await expect(workloadTable).not.toContainText("Overloaded");
  await adminPage.click("#workload-period-none");
  await expect(detail).toContainText("Unscheduled");
  await expect(workloadTable.locator("progress")).toHaveCount(0);
  await adminPage.click("#workload-period-all");
  await expect(detail.locator("li")).toHaveCount(6);
  await expect(workloadTable.locator("progress")).toHaveCount(0);
  await adminPage.click("#workload-detail-close");
  await expect(openTasks).toBeFocused();
  await expect(detail).toHaveCount(0);

  // Viewer -> read-only Portfolios & Workload UI
  await viewerPage.click('[data-nav-view="portfolios"]');
  await viewerPage.locator('[data-testid="portfolio-rollup-table"]').waitFor();
  await expect(viewerPage.locator('[data-testid="portfolio-new-btn"]')).toHaveCount(0);
  await expect(viewerPage.locator("button", { hasText: "Edit projects" })).toHaveCount(0);

  await viewerPage.click('[data-testid="portfolios-tab-workload"]');
  await viewerPage.locator('[data-testid="workload-members-table"]').waitFor();
  await expect(viewerPage.locator("[data-capacity-user]")).toHaveCount(0);

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
