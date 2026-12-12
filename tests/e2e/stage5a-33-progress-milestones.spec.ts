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
  await page.exposeBinding("__proodPr33Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr33Csp?: (m: string) => void }
      ).__proodPr33Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
    "Stage5A PR33 WS",
    `s5a-33-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "PR33 Milestones Project",
    "workspace",
  );
  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
});

test("Stage 5A PR 33: milestones, progress tracking, filter, sort, Board, Timeline, TaskPane", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const scheduledRegular = await createTask(server, adminJar, project.id, {
    title: "Build Milestone UI",
    startOn: today,
    dueOn: today,
  });

  await adminPage.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await adminPage.locator(`[data-task-row="${scheduledRegular.id}"]`).waitFor();

  // Create a milestone from quick-create form in List view
  await adminPage.click('[data-list-add]');
  await adminPage.fill("[data-task-title-input]", "Public Beta Launch");
  await adminPage.selectOption("[data-create-task-kind]", "milestone");
  await adminPage.click("[data-create-task-submit]");

  const milestoneRow = adminPage.locator('tr[data-task-row][data-task-kind="milestone"]');
  await expect(milestoneRow).toBeVisible();
  const milestoneId = (await milestoneRow.getAttribute("data-task-row"))!;
  await expect(milestoneRow.locator('[data-task-kind-badge="milestone"]')).toBeVisible();

  // Inline edit progress on regular task in List view (0% -> 75%)
  await adminPage.click(`[data-inline-edit-progress="${scheduledRegular.id}"]`);
  const progressInput = adminPage.locator(`[data-inline-progress-input="${scheduledRegular.id}"]`);
  await progressInput.fill("75");
  await progressInput.press("Enter");
  await expect(
    adminPage.locator(`[data-task-row="${scheduledRegular.id}"] [data-task-progress="75"]`),
  ).toBeVisible();

  // Reload to verify persistence
  await adminPage.reload();
  await expect(
    adminPage.locator(`[data-task-row="${scheduledRegular.id}"] [data-task-progress="75"]`),
  ).toBeVisible();

  // Open TaskPane for milestone, set dueOn + progress 100%, save
  await adminPage.click(`[data-task-row="${milestoneId}"] [data-list-open-task]`);
  await adminPage.locator("[data-task-pane]").waitFor();
  await adminPage.fill("[data-task-pane-due]", today);
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.fill("[data-task-pane-progress]", "100");
  await expect(adminPage.locator('[data-task-pane-dirty-bar][data-dirty="true"]')).toBeVisible();
  await adminPage.click("[data-task-pane-save]");
  await expect(adminPage.locator('[data-task-pane-dirty-bar][data-dirty="false"]')).toBeAttached();
  await expect(adminPage.locator("[data-task-pane-save]")).toBeHidden();
  await adminPage.click("[data-task-pane-close]");

  // Filter by taskKind=milestone, verify only milestone row visible, then reset
  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.click("[data-filter-add]");
  await adminPage.click('[data-filter-choice="taskKind"]');
  await adminPage.selectOption('[data-task-filter="taskKind"]', "milestone");
  await adminPage.click('[data-list-apply]');
  await expect(adminPage.locator(`[data-task-row="${milestoneId}"]`)).toBeVisible();
  await expect(adminPage.locator(`[data-task-row="${scheduledRegular.id}"]`)).toHaveCount(0);
  await adminPage.click('[data-list-tool="filter"]');
  await expect(adminPage.locator('[data-filter-chip="taskKind"]')).toBeVisible();
  await adminPage.click('[data-filter-chip="taskKind"]');
  await expect(adminPage.locator(`[data-task-row="${scheduledRegular.id}"]`)).toBeVisible();

  // Sort by progress ascending -> 75% regular before 100% milestone
  await adminPage.click('[data-list-tool="sort"]');
  await adminPage.selectOption("[data-list-sort-by]", "progress");
  const rowOrder = await adminPage.locator("tr[data-task-row]").evaluateAll((rows) =>
    rows.map((r) => r.getAttribute("data-task-row")),
  );
  expect(rowOrder.indexOf(scheduledRegular.id)).toBeLessThan(
    rowOrder.indexOf(milestoneId),
  );

  // Board view: verify milestone badge & progress bar
  await adminPage.click('[data-nav-view="board"]');
  await expect(
    adminPage.locator(`[data-board-card="${milestoneId}"][data-task-kind="milestone"] [data-task-kind-badge="milestone"]`),
  ).toBeVisible();
  await expect(
    adminPage.locator(`[data-board-card="${scheduledRegular.id}"] [data-task-progress="75"]`),
  ).toBeVisible();

  // Timeline view: verify milestone diamond & regular progress fill
  await adminPage.click('[data-nav-view="timeline"]');
  const tlMilestone = adminPage.locator(
    `[data-timeline-bar="${milestoneId}"][data-task-kind="milestone"].is-milestone`,
  );
  await expect(tlMilestone).toBeVisible();
  await expect(tlMilestone.locator(".prood-timeline-milestone-diamond")).toBeVisible();

  const tlRegularFill = adminPage.locator(
    `[data-timeline-bar="${scheduledRegular.id}"] .prood-timeline-bar-progress`,
  );
  await expect(tlRegularFill).toBeAttached();

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  const unexpectedConsole = consoleErrors.filter(
    (msg) => !/401 \(Unauthorized\)/.test(msg),
  );
  expect(unexpectedConsole).toEqual([]);
});
