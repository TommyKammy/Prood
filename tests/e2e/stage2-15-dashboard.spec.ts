import {
  expect,
  test,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type {
  MeResponse,
  ProjectDashboardSummaryResponse,
  ProjectDto,
  TaskListResponse,
} from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  patchTask,
  startE2EServer,
  todayIso,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let memberJar: CookieJar;
let workspaceId: string;
let project: ProjectDto;
let statusTodo = "";
let statusDoing = "";
let statusDone = "";
let adminId = "";
let memberId = "";
let childTaskId = "";
let adminContext: BrowserContext;
let adminPage: Page;
let memberContext: BrowserContext;
let memberPage: Page;
const pageErrors: string[] = [];
const cspViolations: string[] = [];
const consoleErrors: string[] = [];

function trackPage(page: Page): void {
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as {
          __proodDashboardCsp?: (message: string) => void;
        }
      ).__proodDashboardCsp?.(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
}

async function login(
  context: BrowserContext,
  email: string,
  password: string,
): Promise<Page> {
  const page = await context.newPage();
  trackPage(page);
  await page.exposeBinding("__proodDashboardCsp", (_source, message: string) => {
    cspViolations.push(message);
  });
  await page.goto("/");
  await page.locator("[data-login-form]").waitFor();
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click('[data-login-form] button[type="submit"]');
  await page.locator('[data-nav-view="list"]').waitFor();
  return page;
}

async function openDashboard(page: Page): Promise<void> {
  await page.locator('[data-nav-view="dashboard"]').click();
  await page.locator("[data-dashboard-root]").waitFor();
  await page.locator("[data-dashboard-grid]").waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll("[data-dashboard-widget]").length >= 5,
  );
}

async function dashboardSummary(
  includeSubtasks: boolean,
): Promise<ProjectDashboardSummaryResponse["summary"]> {
  const res = await api<ProjectDashboardSummaryResponse>(
    server.baseURL,
    `/api/v1/projects/${project.id}/dashboard?includeSubtasks=${
      includeSubtasks ? "true" : "false"
    }`,
    { jar: adminJar },
  );
  expect(res.status).toBe(200);
  return res.data.summary;
}

async function expectedTaskIds(input: {
  status?: string;
  assignee?: string;
  dueBucket?: string;
  completion?: string;
  includeSubtasks: boolean;
  asOfDate: string;
  extraQuery?: string;
}): Promise<string[]> {
  const params = new URLSearchParams();
  if (input.status) params.set("status", input.status);
  if (input.assignee) params.set("assignee", input.assignee);
  if (input.dueBucket) params.set("dueBucket", input.dueBucket);
  if (input.completion) params.set("completion", input.completion);
  if (!input.includeSubtasks) params.set("includeSubtasks", "false");
  params.set("asOfDate", input.asOfDate);
  const res = await api<TaskListResponse>(
    server.baseURL,
    `/api/v1/projects/${project.id}/tasks?${params.toString()}`,
    { jar: adminJar },
  );
  expect(res.status).toBe(200);
  return res.data.tasks.map((task) => task.id).sort();
}

async function rowIds(page: Page): Promise<string[]> {
  return page
    .locator("[data-task-row]")
    .evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-task-row") ?? ""),
    );
}

async function expectTaskIds(page: Page, expected: string[]): Promise<void> {
  await expect
    .poll(async () => (await rowIds(page)).sort().join(","))
    .toBe([...expected].sort().join(","));
}

async function clickDrilldown(
  page: Page,
  kind: string,
  value: string,
): Promise<number> {
  const button = page.locator(
    `[data-drilldown-kind="${kind}"][data-drilldown-value="${value}"]`,
  );
  const count = Number(await button.getAttribute("data-drilldown-count"));
  await button.click();
  await page.locator('[data-nav-view="list"]').waitFor();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("view"))
    .toBe("list");
  return count;
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const workspace = await createWorkspace(
    server,
    adminJar,
    "Dashboard E2E",
    "dashboard-e2e",
  );
  workspaceId = workspace.id;
  project = await createProject(server, adminJar, workspaceId, "Dashboard Project");
  memberJar = await inviteUser(
    server,
    adminJar,
    workspaceId,
    MEMBER_EMAIL,
    "member",
  );
  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");

  const adminMe = await api<MeResponse>(server.baseURL, "/api/v1/me", {
    jar: adminJar,
  });
  const memberMe = await api<MeResponse>(server.baseURL, "/api/v1/me", {
    jar: memberJar,
  });
  adminId = adminMe.data.user.id;
  memberId = memberMe.data.user.id;
  statusTodo = project.statuses.find((status) => status.category === "todo")!.id;
  statusDoing = project.statuses.find(
    (status) => status.category === "in_progress",
  )!.id;
  statusDone = project.statuses.find((status) => status.category === "done")!.id;

  await createTask(server, adminJar, project.id, {
    title: "Overdue",
    statusId: statusTodo,
    assigneeId: adminId,
    dueOn: todayIso(-1),
  });
  await createTask(server, adminJar, project.id, {
    title: "Today",
    statusId: statusDoing,
    assigneeId: memberId,
    dueOn: todayIso(0),
  });
  await createTask(server, adminJar, project.id, {
    title: "Next seven days",
    statusId: statusTodo,
    dueOn: todayIso(3),
  });
  await createTask(server, adminJar, project.id, {
    title: "Later",
    statusId: statusDone,
    assigneeId: adminId,
    dueOn: todayIso(20),
  });
  await createTask(server, adminJar, project.id, {
    title: "No due date",
    statusId: statusTodo,
  });
  const parent = await createTask(server, adminJar, project.id, {
    title: "Parent",
    statusId: statusTodo,
    assigneeId: memberId,
  });
  const child = await createTask(server, adminJar, project.id, {
    title: "Child",
    parentTaskId: parent.id,
    statusId: statusTodo,
    dueOn: todayIso(2),
  });
  childTaskId = child.id;
  const completedAtOnly = await createTask(server, adminJar, project.id, {
    title: "Completed timestamp",
    statusId: statusTodo,
    dueOn: todayIso(1),
  });
  const patched = await patchTask(server, adminJar, completedAtOnly.id, {
    completedAt: new Date().toISOString(),
    expectedVersion: completedAtOnly.version,
  });
  expect(patched.status).toBe(200);
  const deleted = await createTask(server, adminJar, project.id, {
    title: "Deleted",
    statusId: statusTodo,
    dueOn: todayIso(0),
  });
  const deletedRes = await api<{ contractVersion: number }>(
    server.baseURL,
    `/api/v1/tasks/${deleted.id}?expectedVersion=1`,
    { method: "DELETE", jar: adminJar },
  );
  expect(deletedRes.status).toBe(200);

  adminContext = await browser.newContext({ baseURL: server.baseURL });
  adminPage = await login(adminContext, ADMIN_EMAIL, ADMIN_PASSWORD);
  memberContext = await browser.newContext({ baseURL: server.baseURL });
  memberPage = await login(memberContext, MEMBER_EMAIL, USER_PASSWORD);
});

test.afterAll(async () => {
  await adminContext?.close();
  await memberContext?.close();
  await server.close();
});

test("1. renders GridStack widgets and ECharts canvases with zero CSP or console errors", async () => {
  const consoleBaseline = consoleErrors.length;
  await openDashboard(adminPage);

  await expect(adminPage.locator(".grid-stack")).toHaveCount(1);
  await expect(adminPage.locator(".grid-stack-item")).toHaveCount(5);
  await expect(adminPage.locator("[data-dashboard-chart] canvas")).toHaveCount(4);
  await expect(adminPage.locator("[data-dashboard-kpi]")).toHaveCount(3);

  const summary = await dashboardSummary(true);
  await expect(
    adminPage.locator('[data-dashboard-kpi="total"]'),
  ).toHaveText(String(summary.totalTasks));
  await expect(
    adminPage.locator('[data-dashboard-kpi="open"]'),
  ).toHaveText(String(summary.openTasks));
  await expect(
    adminPage.locator('[data-dashboard-kpi="completed"]'),
  ).toHaveText(String(summary.completedTasks));

  for (const entry of summary.byStatus) {
    const button = adminPage.locator(
      `[data-drilldown-kind="status"][data-drilldown-value="${
        entry.statusId ?? "none"
      }"]`,
    );
    await expect(button).toHaveAttribute(
      "data-drilldown-count",
      String(entry.count),
    );
  }

  // Realtime: a task created elsewhere reaches the open dashboard through SSE.
  const before = summary.totalTasks;
  const liveTask = await createTask(server, adminJar, project.id, {
    title: "Realtime added",
    statusId: statusTodo,
    dueOn: todayIso(0),
  });
  await expect(
    adminPage.locator('[data-dashboard-kpi="total"]'),
  ).toHaveText(String(before + 1));
  const deleteLive = await api<{ contractVersion: number }>(
    server.baseURL,
    `/api/v1/tasks/${liveTask.id}?expectedVersion=1`,
    { method: "DELETE", jar: adminJar },
  );
  expect(deleteLive.status).toBe(200);
  await expect(
    adminPage.locator('[data-dashboard-kpi="total"]'),
  ).toHaveText(String(before));

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.slice(consoleBaseline)).toEqual([]);
});

test("2. drill-downs open the exact 15a task-list ID set for every breakdown", async () => {
  const consoleBaseline = consoleErrors.length;
  await openDashboard(adminPage);
  const summary = await dashboardSummary(true);

  const cases: Array<{
    kind: string;
    value: string;
    expected: string[];
  }> = [
    {
      kind: "status",
      value: summary.byStatus.find((entry) => entry.statusId === statusTodo)!
        .statusId!,
      expected: await expectedTaskIds({
        status: statusTodo,
        includeSubtasks: true,
        asOfDate: summary.asOfDate,
      }),
    },
    {
      kind: "due",
      value: "overdue",
      expected: await expectedTaskIds({
        dueBucket: "overdue",
        includeSubtasks: true,
        asOfDate: summary.asOfDate,
      }),
    },
    {
      kind: "assignee",
      value: "unassigned",
      expected: await expectedTaskIds({
        assignee: "unassigned",
        includeSubtasks: true,
        asOfDate: summary.asOfDate,
      }),
    },
    {
      kind: "completion",
      value: "open",
      expected: await expectedTaskIds({
        completion: "incomplete",
        includeSubtasks: true,
        asOfDate: summary.asOfDate,
      }),
    },
  ];

  for (const entry of cases) {
    if ((await adminPage.locator("[data-dashboard-root]").count()) === 0) {
      await openDashboard(adminPage);
    }
    const shownCount = await clickDrilldown(
      adminPage,
      entry.kind,
      entry.value,
    );
    expect(shownCount).toBe(entry.expected.length);
    await expectTaskIds(adminPage, entry.expected);
    if (entry.kind === "status") {
      await expect(adminPage.locator('[data-nav-view="dashboard"]')).toBeVisible();
    }
  }

  // Exclude subtasks: unchecking the toggle updates the summary and drill-down URL.
  await openDashboard(adminPage);
  const withoutSubtasks = await dashboardSummary(false);
  await adminPage.locator("[data-dashboard-include-subtasks]").uncheck();
  await expect(
    adminPage.locator('[data-dashboard-kpi="total"]'),
  ).toHaveText(String(withoutSubtasks.totalTasks));
  const todoCount = withoutSubtasks.byStatus.find(
    (entry) => entry.statusId === statusTodo,
  )!.count;
  await clickDrilldown(adminPage, "status", statusTodo);
  const url = new URL(adminPage.url());
  expect(url.searchParams.get("includeSubtasks")).toBe("false");
  const expectedExcluding = await expectedTaskIds({
    status: statusTodo,
    includeSubtasks: false,
    asOfDate: withoutSubtasks.asOfDate,
  });
  expect(todoCount).toBe(expectedExcluding.length);
  await expectTaskIds(adminPage, expectedExcluding);
  expect(await rowIds(adminPage)).not.toContain(childTaskId);

  // Keyboard activation uses the same filter path.
  await openDashboard(adminPage);
  const keyboardButton = adminPage.locator(
    '[data-drilldown-kind="due"][data-drilldown-value="today"]',
  );
  await keyboardButton.focus();
  await adminPage.keyboard.press("Enter");
  await expect
    .poll(() => new URL(adminPage.url()).searchParams.get("dueBucket"))
    .toBe("today");

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.slice(consoleBaseline)).toEqual([]);
});

test("3. layout move/save survives reload, stays per-user, and resets", async () => {
  const consoleBaseline = consoleErrors.length;
  await openDashboard(adminPage);
  const summaryWidget = adminPage.locator('[data-widget-id="summary_kpi"]');
  const statusWidget = adminPage.locator('[data-widget-id="status_chart"]');
  await expect(summaryWidget).toHaveAttribute("data-dashboard-y", "0");
  await expect(statusWidget).toHaveAttribute("data-dashboard-y", "2");

  await adminPage
    .locator('[data-dashboard-move-down="summary_kpi"]')
    .click();
  await expect(summaryWidget).toHaveAttribute("data-dashboard-y", "2");
  await adminPage.locator("[data-dashboard-save]").click();
  await expect(
    adminPage.locator('[data-dashboard-save-status="saved"]'),
  ).toBeVisible();

  await adminPage.reload();
  await adminPage.locator("[data-dashboard-root]").waitFor();
  await openDashboard(adminPage);
  await expect(
    adminPage.locator('[data-widget-id="summary_kpi"]'),
  ).toHaveAttribute("data-dashboard-y", "2");

  // A different member sees the untouched default layout.
  await memberPage.goto(`/?workspace=${workspaceId}&project=${project.id}&view=dashboard`);
  await memberPage.locator("[data-dashboard-root]").waitFor();
  await memberPage.locator("[data-dashboard-grid]").waitFor();
  await expect(
    memberPage.locator('[data-widget-id="summary_kpi"]'),
  ).toHaveAttribute("data-dashboard-y", "0");

  await openDashboard(adminPage);
  await adminPage.locator("[data-dashboard-reset]").click();
  await expect(
    adminPage.locator('[data-dashboard-save-status="saved"]'),
  ).toBeVisible();
  await adminPage.reload();
  await adminPage.locator("[data-dashboard-root]").waitFor();
  await openDashboard(adminPage);
  await expect(
    adminPage.locator('[data-widget-id="summary_kpi"]'),
  ).toHaveAttribute("data-dashboard-y", "0");

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.slice(consoleBaseline)).toEqual([]);
});
