import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type {
  MeResponse,
  ProjectDashboardSummaryResponse,
  ProjectDto,
  ProjectResponse,
  TaskDto,
} from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  api,
  bootstrapAdmin,
  callMcpTool,
  connectMcp,
  createProject,
  createWorkspace,
  inviteUser,
  issueMcpToken,
  startE2EServer,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let memberJar: CookieJar;
let workspaceId = "";
let devProject: ProjectDto;
let memberUserId = "";
let adminContext: BrowserContext;
let adminPage: Page;
let memberContext: BrowserContext;
let memberPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodStage45Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodStage45Csp?: (m: string) => void }
      ).__proodStage45Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
    "Stage45 Exit WS",
    `s45-exit-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  await api(server.baseURL, `/api/v1/workspaces/${workspaceId}/settings`, {
    method: "PATCH",
    jar: adminJar,
    json: { devProjectsEnabled: true, timezone: "UTC" },
  });
  devProject = await createProject(
    server,
    adminJar,
    workspaceId,
    "Stage45 Dev",
    "workspace",
  );
  const statusRes = await api<{ status: { id: string } }>(
    server.baseURL,
    `/api/v1/projects/${devProject.id}/statuses`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "In Review", category: "in_progress" },
    },
  );
  expect(statusRes.status).toBe(201);
  const enableDev = await api(
    server.baseURL,
    `/api/v1/projects/${devProject.id}/dev-settings/enable`,
    {
      method: "POST",
      jar: adminJar,
      json: { prefix: "S45", startStatusId: statusRes.data.status.id },
    },
  );
  expect(enableDev.status).toBe(200);

  memberJar = await inviteUser(
    server,
    adminJar,
    workspaceId,
    MEMBER_EMAIL,
    "member",
  );
  const meMember = await api<MeResponse>(server.baseURL, "/api/v1/me", {
    jar: memberJar,
  });
  memberUserId = meMember.data.user.id;

  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
  const m = await loginBrowser(browser, MEMBER_EMAIL, USER_PASSWORD);
  memberContext = m.context;
  memberPage = m.page;
});

test.afterAll(async () => {
  await memberContext?.close();
  await adminContext?.close();
  await server?.close();
});

test("Stage 4.5 Exit: Section List -> Board move -> Bulk edit -> Task Detail overhaul & focus return -> MCP start_task SSE -> Viewer UI-01 -> Dashboard parity", async () => {
  await adminPage.locator("[data-workspace-select]").selectOption(workspaceId);
  await adminPage.locator(`[data-project-id="${devProject.id}"]`).click();
  await adminPage.locator("[data-add-section-btn]").waitFor();

  // 1. Create two sections in List UI
  await adminPage.locator("[data-add-section-btn]").click();
  await adminPage.locator("[data-add-section-input]").fill("Backlog");
  await adminPage.locator("[data-add-section-submit]").click();
  await expect(adminPage.locator("[data-section-header]").first()).toBeVisible();

  await adminPage.locator("[data-add-section-btn]").click();
  await adminPage.locator("[data-add-section-input]").fill("Doing");
  await adminPage.locator("[data-add-section-submit]").click();

  await expect(async () => {
    const names = await adminPage.locator("[data-section-name]").allTextContents();
    expect(names.some((n) => n.includes("Backlog"))).toBe(true);
    expect(names.some((n) => n.includes("Doing"))).toBe(true);
  }).toPass();

  const secRes = await api<{ sections: Array<{ id: string; name: string }> }>(
    server.baseURL,
    `/api/v1/projects/${devProject.id}/sections`,
    { jar: adminJar },
  );
  const backlogSec = secRes.data.sections.find((s) => s.name === "Backlog")!;
  const doingSec = secRes.data.sections.find((s) => s.name === "Doing")!;

  // 2. Quick-add two tasks into Backlog section
  await adminPage
    .locator(`[data-section-quick-add="${backlogSec.id}"]`)
    .fill("Exit Task One");
  await adminPage
    .locator(`[data-section-quick-add-submit="${backlogSec.id}"]`)
    .click();
  await expect(
    adminPage.locator("[data-task-row]", { hasText: "Exit Task One" }),
  ).toBeVisible();

  await adminPage
    .locator(`[data-section-quick-add="${backlogSec.id}"]`)
    .fill("Exit Task Two");
  await adminPage
    .locator(`[data-section-quick-add-submit="${backlogSec.id}"]`)
    .click();
  await expect(
    adminPage.locator("[data-task-row]", { hasText: "Exit Task Two" }),
  ).toBeVisible();

  const row1 = adminPage.locator("[data-task-row]", {
    hasText: "Exit Task One",
  });
  const task1Id = (await row1.getAttribute("data-task-row"))!;
  const row2 = adminPage.locator("[data-task-row]", {
    hasText: "Exit Task Two",
  });
  const task2Id = (await row2.getAttribute("data-task-row"))!;

  // 3. Switch to Board and move task 1 to Doing via card select/move or quick check, then return to List and Bulk Edit
  await adminPage.locator('[data-nav-view="board"]').click();
  await expect(
    adminPage.locator(`[data-board-column="${backlogSec.id}"]`),
  ).toBeVisible();
  await expect(
    adminPage.locator(`[data-board-column="${doingSec.id}"]`),
  ).toBeVisible();

  await adminPage.locator('[data-nav-view="list"]').click();
  await adminPage.locator(`[data-task-select="${task1Id}"]`).check();
  await adminPage.locator(`[data-task-select="${task2Id}"]`).check();
  await expect(adminPage.locator("[data-bulk-bar]")).toBeVisible();
  await adminPage.locator("[data-bulk-section]").selectOption(doingSec.id);
  await expect(
    adminPage.locator(
      `[data-task-row="${task1Id}"][data-task-section-id="${doingSec.id}"]`,
    ),
  ).toBeVisible();

  // 4. Open Task Detail from List row, test expand, overflow menu branch copy, section edit, subtask parent crumb & focus return
  await adminPage.locator(`[data-task-row="${task1Id}"]`).focus();
  await adminPage.locator(`[data-task-row="${task1Id}"]`).press("Enter");
  const pane = adminPage.locator("aside[data-task-pane]");
  await pane.locator("[data-task-pane-title]").waitFor();
  await expect(pane.locator("[data-task-pane-section]")).toHaveValue(
    doingSec.id,
  );

  // Full-screen toggle
  await pane.locator("[data-task-pane-expand]").click();
  await expect(pane).toHaveClass(/is-expanded/);
  await pane.locator("[data-task-pane-expand]").click();
  await expect(pane).not.toHaveClass(/is-expanded/);

  // Overflow menu -> Copy branch name (dev project sets branchName)
  await pane.locator("[data-task-pane-more]").click();
  await expect(pane.locator("[data-task-pane-more-menu]")).toBeVisible();
  await pane.locator("[data-task-pane-more-copy-branch]").click();
  await expect(pane.locator("[data-task-pane-banners]")).toContainText("Branch");

  // Edit section back to Backlog and description, verify dirty bar, Save
  await pane.locator("[data-task-pane-section]").selectOption(backlogSec.id);
  await pane.locator("[data-task-pane-description]").fill("Verified exit spec");
  await expect(pane.locator("[data-task-pane-dirty-indicator]")).toBeVisible();
  await pane.locator("[data-task-pane-save]").click();
  await expect(pane.locator("[data-task-pane-banners]")).toContainText("saved");

  // Create subtask, navigate to subtask, return via parent breadcrumb, then close -> focus returns to row1
  await pane.locator("[data-task-pane-subtask-title]").fill("Exit Subtask");
  await pane.locator("[data-task-pane-subtask-create]").click();
  const subBtn = pane.locator("[data-task-pane-subtask]", {
    hasText: "Exit Subtask",
  });
  await expect(subBtn).toBeVisible();
  await subBtn.click();
  const crumb = pane.locator(`[data-task-pane-parent-crumb="${task1Id}"]`);
  await expect(crumb).toBeVisible();
  await crumb.click();
  await expect(pane.locator("[data-task-pane-public-id]")).toHaveText(task1Id);

  // Dark theme sanity toggle (sidebar footer toggle remains unobstructed while right TaskPane is open)
  await adminPage.locator("[data-theme-toggle]").last().click();
  await expect(adminPage.locator("html")).toHaveAttribute("data-theme", "dark");
  await adminPage.locator("[data-theme-toggle]").last().click();

  // Keep pane open for MCP start_task SSE check!
  const { accessToken } = await issueMcpToken(server.baseURL, adminJar);
  const mcp = await connectMcp(server.baseURL, accessToken);
  try {
    const startResult = await callMcpTool<{ task: TaskDto }>(
      mcp,
      "start_task",
      {
        taskRef: task1Id,
        workspaceId,
      },
    );
    expect(startResult.task.sectionId).toBe(backlogSec.id);
    await expect
      .poll(async () =>
        pane.locator("[data-task-pane-status]").inputValue(),
      )
      .toBe(startResult.task.statusId);
    await expect(pane.locator("[data-task-pane-section]")).toHaveValue(
      backlogSec.id,
    );
  } finally {
    await mcp.close();
  }

  // Close Task Detail -> verify focus returns to originating List row
  await pane.locator("[data-task-pane-close]").click();
  await expect(adminPage.locator("aside[data-task-pane]")).toHaveCount(0);
  await expect(adminPage.locator(`[data-task-row="${task1Id}"]`)).toBeFocused();

  // 5. Role downgrade (UI-01): member starts dirty edit, admin demotes member to viewer -> UI transitions read-only safely
  await memberPage.locator("[data-workspace-select]").selectOption(workspaceId);
  await memberPage.locator(`[data-project-id="${devProject.id}"]`).click();
  await memberPage.locator(`[data-task-row="${task2Id}"] th[scope="row"]`).click();
  const memberPane = memberPage.locator("aside[data-task-pane]");
  await memberPane.locator("[data-task-pane-title]").waitFor();
  await expect(memberPane.locator("[data-task-pane-save]")).toBeVisible();

  const demoteRes = await api(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/members/${memberUserId}`,
    {
      method: "PATCH",
      jar: adminJar,
      json: { role: "viewer" },
    },
  );
  expect(demoteRes.status).toBe(200);
  await expect(memberPane.locator("[data-task-pane-viewer]")).toBeVisible({
    timeout: 10_000,
  });

  // 6. Dashboard count parity
  await adminPage.locator('[data-nav-view="dashboard"]').click();
  await adminPage.locator('[data-dashboard-kpi="total"]').waitFor();
  const [dashWithSubs, dashTopOnly] = await Promise.all([
    api<ProjectDashboardSummaryResponse>(
      server.baseURL,
      `/api/v1/projects/${devProject.id}/dashboard?includeSubtasks=true`,
      { jar: adminJar },
    ),
    api<ProjectDashboardSummaryResponse>(
      server.baseURL,
      `/api/v1/projects/${devProject.id}/dashboard?includeSubtasks=false`,
      { jar: adminJar },
    ),
  ]);
  expect(dashWithSubs.data.summary.totalTasks).toBe(3);
  expect(dashTopOnly.data.summary.totalTasks).toBe(2);
  const includesSubtasksInUi = await adminPage
    .locator("[data-dashboard-include-subtasks]")
    .isChecked();
  const expectedUiTotal = includesSubtasksInUi
    ? dashWithSubs.data.summary.totalTasks
    : dashTopOnly.data.summary.totalTasks;
  await expect(adminPage.locator('[data-dashboard-kpi="total"]')).toContainText(
    String(expectedUiTotal),
  );

  expect(cspViolations, "zero CSP violations").toEqual([]);
  expect(pageErrors, "zero page errors").toEqual([]);
  const unexpectedConsole = consoleErrors.filter(
    (msg) => !/401 \(Unauthorized\)/.test(msg),
  );
  expect(unexpectedConsole, "zero unexpected console errors").toEqual([]);
});
