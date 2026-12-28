import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { addDaysToIsoDate } from "@prood/domain";
import type { ProjectDto, TaskDto } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  callMcpTool,
  connectMcp,
  cookieHeader,
  createProject,
  createTask,
  createWorkspace,
  getTask,
  inviteUser,
  issueGrantedToken,
  patchTask,
  signInWithJar,
  startE2EServer,
  defaultWorkspaceClock,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let filterClock: ReturnType<typeof defaultWorkspaceClock> | undefined;
let adminJar: CookieJar;
let memberJar: CookieJar;
let workspaceId: string;
let alpha: ProjectDto;
let beta: ProjectDto;
let secret: ProjectDto;
let adminId: string;
let memberId: string;
let statusTodo: string;
let statusInProgress: string;
let mainTaskId = "";
let boardAId = "";
let boardBId = "";
let privateTaskId = "";
let adminContext: BrowserContext;
let adminPage: Page;
const pageErrors: string[] = [];
const cspViolations: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodCspViolation", (_source, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const report = `${event.violatedDirective} ${event.blockedURI}`;
      (
        window as unknown as {
          __proodCspViolation?: (message: string) => void;
        }
      ).__proodCspViolation?.(report);
    });
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
}

async function login(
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
  await page.locator("[data-list-toolbar]").waitFor();
  return { context, page };
}

async function selectProject(page: Page, projectId: string): Promise<void> {
  await page.locator(`[data-project-id="${projectId}"]`).click();
  await page.locator("[data-list-toolbar]").waitFor();
}

async function openTaskFromRow(page: Page, taskId: string): Promise<void> {
  const row = page.locator(`[data-task-row="${taskId}"]`);
  await row.waitFor();
  await row.locator('[data-list-open-task]').click();
  await page.locator("aside[data-task-pane]").waitFor();
}

function queryParam(page: Page, key: string): string | null {
  return new URL(page.url()).searchParams.get(key);
}

async function rowIds(page: Page): Promise<string[]> {
  return page.locator("[data-task-row]").evaluateAll((rows) =>
    rows.map((row) => row.getAttribute("data-task-row") ?? ""),
  );
}

async function columnCardIds(page: Page, statusId: string): Promise<string[]> {
  return page
    .locator(`[data-board-column="${statusId}"] [data-board-card]`)
    .evaluateAll((cards) =>
      cards.map((card) => card.getAttribute("data-board-card") ?? ""),
    );
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer({ now: () => filterClock?.now() ?? new Date() });
  adminJar = await bootstrapAdmin(server);
  const workspace = await createWorkspace(server, adminJar, "E2E Workspace", "e2e");
  workspaceId = workspace.id;
  alpha = await createProject(server, adminJar, workspaceId, "Alpha");
  beta = await createProject(server, adminJar, workspaceId, "Beta");
  secret = await createProject(server, adminJar, workspaceId, "Secret", "private");
  memberJar = await inviteUser(server, adminJar, workspaceId, MEMBER_EMAIL, "member");
  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");
  const adminMe = await api<{ user: { id: string } }>(
    server.baseURL,
    "/api/v1/me",
    { jar: adminJar },
  );
  const memberMe = await api<{ user: { id: string } }>(
    server.baseURL,
    "/api/v1/me",
    { jar: memberJar },
  );
  adminId = adminMe.data.user.id;
  memberId = memberMe.data.user.id;
  statusTodo = alpha.statuses.find((status) => status.category === "todo")!.id;
  statusInProgress = alpha.statuses.find(
    (status) => status.category === "in_progress",
  )!.id;

  const privateTask = await createTask(server, adminJar, secret.id, {
    title: "Private Secret Task",
  });
  privateTaskId = privateTask.id;

  adminContext = (await login(browser, ADMIN_EMAIL, ADMIN_PASSWORD)).context;
  adminPage = adminContext.pages()[0]!;
  await selectProject(adminPage, alpha.id);
});

test.afterEach(() => {
  filterClock = undefined;
});

test.afterAll(async () => {
  await adminContext?.close();
  if (server) await server.close();
});

test("1. TaskPane edits, subtasks, copy, Board reorder/move, reload persistence", async () => {
  const page = adminPage;
  await selectProject(page, alpha.id);
  await page.click('[data-list-add]');
  await page.fill("[data-task-title-input]", "Primary task");
  await page.click("[data-create-task-submit]");
  const row = page.locator("[data-task-row]", { hasText: "Primary task" });
  await row.waitFor();
  mainTaskId = (await row.getAttribute("data-task-row"))!;

  await openTaskFromRow(page, mainTaskId);
  const pane = page.locator("aside[data-task-pane]");
  await pane.locator("[data-task-pane-title]").waitFor();
  await pane.locator('[data-task-desc-mode="markdown"]').click();
  await pane.locator("[data-task-pane-description]").fill("Detailed description");
  await pane.locator("[data-task-pane-due]").fill("2026-12-15");
  await page.waitForFunction(
    (id) =>
      Boolean(
        document.querySelector(
          `[data-task-pane-assignee] option[value="${id}"]`,
        ),
      ),
    memberId,
  );
  await pane.locator("[data-task-pane-assignee]").selectOption(memberId);
  await pane.locator("[data-task-pane-status]").selectOption(statusInProgress);

  await pane.locator("[data-pane-group=fields] > summary").click();
  await pane.locator("[data-task-pane-completed-at]").fill("not-a-date");
  await expect(pane.locator("[data-task-pane-banners]")).toContainText(
    "ISO-8601",
  );
  await pane.locator("[data-task-pane-completed-at]").fill(
    "2026-11-30T12:00:00Z",
  );
  await expect(pane.locator("[data-task-pane-save]")).toBeHidden();
  await expect(pane.locator("[data-task-pane-version]")).not.toContainText(
    "Version 1",
  );

  await pane.locator("[data-pane-group=related] > summary").click();
  await pane.locator("[data-task-pane-subtask-title]").fill("Child task");
  await pane.locator("[data-task-pane-subtask-create]").click();
  await expect(
    pane.locator("[data-task-pane-subtask]", { hasText: "Child task" }),
  ).toBeVisible();

  const originalId = (
    await pane.locator("[data-task-pane-public-id]").textContent()
  )?.trim();
  await pane.locator("[data-task-pane-copy]").click();
  await expect
    .poll(async () => (await pane.locator("[data-task-pane-public-id]").textContent())?.trim())
    .not.toBe(originalId);
  await pane.locator("[data-task-pane-close]").click();
  await expect(page.locator("aside[data-task-pane]")).toHaveCount(0);

  boardAId = (await createTask(server, adminJar, alpha.id, { title: "Board A" })).id;
  boardBId = (await createTask(server, adminJar, alpha.id, { title: "Board B" })).id;
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await page.locator('[data-nav-view="board"]').click();
  await page.locator(`[data-board-column="${statusTodo}"]`).waitFor();

  const beforeOrder = await columnCardIds(page, statusTodo);
  expect(beforeOrder).toContain(boardBId);
  await page.locator(`[data-board-card-menu="${boardBId}"]`).click();
  await page.locator(`[data-board-move-up="${boardBId}"]`).click();
  await expect
    .poll(async () => (await columnCardIds(page, statusTodo)).indexOf(boardBId))
    .toBe(beforeOrder.indexOf(boardBId) - 1);
  const reordered = await columnCardIds(page, statusTodo);

  await page.locator(`[data-board-card-menu="${boardAId}"]`).click();
  await page
    .locator(`[data-board-move-status="${boardAId}"]`)
    .selectOption(statusInProgress);
  await expect
    .poll(async () => (await columnCardIds(page, statusInProgress)).includes(boardAId))
    .toBe(true);

  await page.reload();
  await page.locator(`[data-board-column="${statusTodo}"]`).waitFor();
  const expectedTodoAfterMove = reordered.filter((id) => id !== boardAId);
  await expect
    .poll(async () => columnCardIds(page, statusTodo))
    .toEqual(expectedTodoAfterMove);
  await expect
    .poll(async () => (await columnCardIds(page, statusInProgress)).includes(boardAId))
    .toBe(true);

  await page.locator('[data-nav-view="list"]').click();
  await page.locator("[data-list-toolbar]").waitFor();
  await expect.poll(async () => (await rowIds(page)).length).toBeGreaterThan(0);
  const listIds = await rowIds(page);
  const boardTodoIds = await columnCardIds(page, statusTodo);
  expect(listIds.filter((id) => boardTodoIds.includes(id))).toEqual(boardTodoIds);

  await openTaskFromRow(page, mainTaskId);
  await pane.locator('[data-task-desc-mode="markdown"]').click();
  await expect(pane.locator("[data-task-pane-description]")).toHaveValue(
    "Detailed description",
  );
  await expect(pane.locator("[data-task-pane-due]")).toHaveValue("2026-12-15");
  await expect(pane.locator("[data-task-pane-assignee]")).toHaveValue(memberId);
  await expect(pane.locator("[data-task-pane-completed-at]")).toHaveValue(
    "2026-11-30T12:00:00Z",
  );
  await expect(pane.locator("[data-task-pane-status]")).toHaveValue(
    statusInProgress,
  );

  await pane.locator("[data-task-pane-more]").click();
  await pane.locator("[data-task-pane-more-compare]").click();
  await page.locator('[data-nav-view="board"]').click();
  await expect(page.locator('[data-builtin-view-tab="board"]')).toHaveAttribute("aria-selected", "true");
  await expect(pane.locator("[data-task-pane-public-id]")).toHaveText(mainTaskId);
  await page.goBack();
  await expect(page.locator('[data-builtin-view-tab="list"]')).toHaveAttribute("aria-selected", "true");
  await expect(pane.locator("[data-task-pane-public-id]")).toHaveText(mainTaskId);

  await page.reload();
  await pane.locator("[data-task-pane-title]").waitFor();
  await expect(pane.locator("[data-task-pane-public-id]")).toHaveText(mainTaskId);
  await pane.locator('[data-task-desc-mode="markdown"]').click();
  await expect(pane.locator("[data-task-pane-description]")).toHaveValue(
    "Detailed description",
  );
  await pane.locator("[data-task-pane-close]").click();
});

test("2. List filters survive URL reload and match the 15a contract", async () => {
  const page = adminPage;
  await selectProject(page, alpha.id);
  filterClock = defaultWorkspaceClock();
  const { today } = filterClock;
  await createTask(server, adminJar, alpha.id, {
    title: "Filter Today",
    assigneeId: memberId,
    dueOn: today,
  });
  const fLater = await createTask(server, adminJar, alpha.id, {
    title: "Filter Later",
    dueOn: addDaysToIsoDate(today, 10),
  });
  const fCompleted = await createTask(server, adminJar, alpha.id, {
    title: "Filter Completed",
    dueOn: addDaysToIsoDate(today, 20),
  });
  await patchTask(server, adminJar, fCompleted.id, {
    completedAt: filterClock.now().toISOString(),
    expectedVersion: fCompleted.version,
  });
  const fParent = await createTask(server, adminJar, alpha.id, {
    title: "Filter Parent",
    dueOn: today,
  });
  await createTask(server, adminJar, alpha.id, {
    title: "Filter Subtask",
    parentTaskId: fParent.id,
    dueOn: today,
  });
  await createTask(server, adminJar, alpha.id, {
    title: "Filter No Status",
    statusId: null,
  });
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();

  await page.click('[data-list-tool="filter"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="status"]');
  await page.locator('[data-task-filter="status"]').selectOption(statusTodo);
  await page.click('[data-list-apply]');
  await expect.poll(async () => queryParam(page, "status")).toBe(statusTodo);
  await expect
    .poll(async () => {
      const statuses = await page
        .locator("[data-task-row] [data-task-status]")
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-task-status") ?? ""),
        );
      return statuses.length > 0 && statuses.every((id) => id === statusTodo);
    })
    .toBe(true);

  const sseMove = await patchTask(server, adminJar, fLater.id, {
    statusId: statusInProgress,
    expectedVersion: fLater.version,
  });
  expect(sseMove.status).toBe(200);
  await expect(page.locator(`[data-task-row="${fLater.id}"]`)).toHaveCount(0);

  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await page.click('[data-list-tool="filter"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="status"]');
  await expect(page.locator('[data-task-filter="status"]')).toHaveValue(statusTodo);
  await expect(page.getByText("Filter Today")).toBeVisible();
  await expect(page.getByText("Filter No Status")).toHaveCount(0);

  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="assignee"]');
  await page.waitForFunction(
    (id) =>
      Boolean(document.querySelector(`[data-task-filter="assignee"] option[value="${id}"]`)),
    memberId,
  );
  const filteredResPromise = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/v1/projects/${alpha.id}/tasks`) &&
      res.url().includes(`assignee=${encodeURIComponent(memberId)}`),
  );
  await page.locator('[data-task-filter="assignee"]').selectOption(memberId);
  await page.click('[data-list-apply]');
  await page.click('[data-list-tool="filter"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="assignee"]');
  await expect(page.locator('[data-task-filter="assignee"]')).toHaveValue(memberId);
  await expect.poll(async () => queryParam(page, "assignee")).toBe(memberId);
  const filteredRes = await filteredResPromise;
  expect(
    filteredRes.status(),
    `filtered tasks response ${filteredRes.url()}`,
  ).toBe(200);
  await expect
    .poll(async () => {
      const assignees = await page
        .locator("[data-task-row] [data-task-assignee]")
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-task-assignee") ?? ""),
        );
      return {
        ok: assignees.length > 0 && assignees.every((id) => id === memberId),
        assignees,
        url: page.url(),
      };
    })
    .toEqual(expect.objectContaining({ ok: true }));

  await page.locator('[data-task-filter="assignee"]').selectOption("");
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="dueBucket"]');
  await page.locator('[data-task-filter="dueBucket"]').selectOption("today");
  await page.click('[data-list-apply]');
  await expect.poll(async () => queryParam(page, "dueBucket")).toBe("today");
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await page.click('[data-list-tool="filter"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="dueBucket"]');
  await expect(page.locator('[data-task-filter="dueBucket"]')).toHaveValue("today");
  await expect(page.getByText("Filter Today")).toBeVisible();
  await expect(page.getByText("Filter Later")).toHaveCount(0);

  await page.locator('[data-task-filter="dueBucket"]').selectOption("");
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="completion"]');
  await page.locator('[data-task-filter="completion"]').selectOption("completed");
  await page.click('[data-list-apply]');
  await expect.poll(async () => queryParam(page, "completion")).toBe("completed");
  await expect(page.getByText("Filter Completed")).toBeVisible();
  await expect(page.getByText("Filter Today")).toHaveCount(0);
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await page.click('[data-list-tool="filter"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="completion"]');
  await expect(page.locator('[data-task-filter="completion"]')).toHaveValue(
    "completed",
  );

  await page.locator("[data-task-filter-reset]").click();
  await expect.poll(async () => queryParam(page, "completion")).toBeNull();
  // Reset updates the URL before the unfiltered list replaces the toolbar.
  // Wait for the subtask to return before opening the next filter.
  await expect(page.getByText("Filter Subtask")).toBeVisible();
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="includeSubtasks"]');
  await page.locator('[data-task-filter="includeSubtasks"]').uncheck();
  await page.click('[data-list-apply]');
  await expect.poll(async () => queryParam(page, "includeSubtasks")).toBe("false");
  await expect(page.getByText("Filter Subtask")).toHaveCount(0);
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await page.click('[data-list-tool="filter"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="includeSubtasks"]');
  await expect(page.locator('[data-task-filter="includeSubtasks"]')).not.toBeChecked();
  await expect(page.getByText("Filter Subtask")).toHaveCount(0);

  await page.goto(
    `/?workspace=${workspaceId}&project=${alpha.id}&view=list&status=${statusTodo}&dueBucket=today&asOfDate=${today}`,
  );
  await page.locator("[data-list-toolbar]").waitFor();
  await page.click('[data-list-tool="filter"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="status"]');
  await page.click("[data-filter-add]");
  await page.click('[data-filter-choice="dueBucket"]');
  await expect(page.locator('[data-task-filter="status"]')).toHaveValue(statusTodo);
  await expect(page.locator('[data-task-filter="dueBucket"]')).toHaveValue("today");
  expect(queryParam(page, "asOfDate")).toBe(today);
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  expect(queryParam(page, "asOfDate")).toBe(today);

  await page.click('[data-list-tool="filter"]');
  await page.locator("[data-task-filter-reset]").click();
  await expect.poll(async () => queryParam(page, "status")).toBeNull();
  await expect(page.getByText("Filter Later")).toBeVisible();
  await expect(page.getByText("Filter Subtask")).toBeVisible();
});

test("3. MCP start_task reaches the open TaskPane through SSE and fresh opens", async () => {
  const page = adminPage;
  await selectProject(page, alpha.id);
  const mcpTask = await createTask(server, adminJar, alpha.id, {
    title: "MCP Live Task",
  });
  const mcpAfter = await createTask(server, adminJar, alpha.id, {
    title: "MCP After Task",
  });
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await openTaskFromRow(page, mcpTask.id);
  const pane = page.locator("aside[data-task-pane]");
  await pane.locator("[data-task-pane-title]").waitFor();
  const initialVersion = (
    await pane.locator("[data-task-pane-version]").textContent()
  )!.trim();

  const token = await issueGrantedToken(server, adminJar);
  const client = await connectMcp(server.baseURL, token.accessToken);
  try {
    await callMcpTool<{ task: TaskDto }>(client, "start_task", {
      taskRef: mcpTask.id,
    });
    await expect
      .poll(async () => pane.locator("[data-task-pane-version]").textContent())
      .not.toBe(initialVersion);
    await expect(pane.locator("[data-task-pane-assignee]")).toHaveValue(adminId);
    await expect(pane.locator("[data-task-pane-title]")).toHaveValue(
      "MCP Live Task",
    );

    await callMcpTool<{ task: TaskDto }>(client, "start_task", {
      taskRef: mcpAfter.id,
    });
    await pane.locator("[data-task-pane-close]").click();
    await openTaskFromRow(page, mcpAfter.id);
    await expect(pane.locator("[data-task-pane-assignee]")).toHaveValue(adminId);
    const afterVersion = (
      await pane.locator("[data-task-pane-version]").textContent()
    )!.trim();
    expect(afterVersion).not.toContain("Version 1");
    await pane.locator("[data-task-pane-close]").click();
  } finally {
    await client.close();
  }
});

test("4. Dirty draft is protected from SSE and 409 conflict, then reloads latest", async () => {
  const page = adminPage;
  await selectProject(page, alpha.id);
  const conflictTask = await createTask(server, adminJar, alpha.id, {
    title: "Conflict Task",
  });
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await openTaskFromRow(page, conflictTask.id);
  const pane = page.locator("aside[data-task-pane]");
  await pane.locator("[data-task-pane-title]").waitFor();
  await pane.locator("[data-task-pane-title]").fill("Draft Conflict Title");

  const remote = await patchTask(server, adminJar, conflictTask.id, {
    title: "Remote Conflict Title",
    expectedVersion: conflictTask.version,
  });
  expect(remote.status).toBe(200);
  await expect(
    pane.locator("[data-task-pane-remote-update]"),
  ).toBeVisible();
  await expect(pane.locator("[data-task-pane-title]")).toHaveValue(
    "Draft Conflict Title",
  );

  const conflict = pane.locator("[data-task-pane-conflict]");
  await expect(conflict).toBeVisible();
  await expect(conflict).toContainText("current version 2");
  await expect(pane.locator("[data-task-pane-title]")).toHaveValue(
    "Draft Conflict Title",
  );
  const serverTask = await getTask(server, adminJar, conflictTask.id);
  expect(serverTask.task?.title).toBe("Remote Conflict Title");

  await pane
    .locator('[data-task-pane-banner="conflict-reload"] [data-task-pane-reload-latest]')
    .click();
  await expect(pane.locator("[data-task-pane-title]")).toHaveValue(
    "Remote Conflict Title",
  );
  await expect(pane.locator("[data-task-pane-conflict]")).toHaveCount(0);
  await expect(pane.locator("[data-task-pane-version]")).toContainText(
    "Version 2",
  );
  await pane.locator("[data-task-pane-close]").click();
});

test("5. Delete, project move, viewers, private 404, and request guards", async ({ browser }) => {
  const page = adminPage;
  await selectProject(page, alpha.id);
  const viewerTask = await createTask(server, adminJar, alpha.id, {
    title: "Viewer Read Task",
  });
  const deleteTask = await createTask(server, adminJar, alpha.id, {
    title: "Delete Me",
  });
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await openTaskFromRow(page, deleteTask.id);
  const pane = page.locator("aside[data-task-pane]");
  await pane.locator("[data-pane-group=fields] > summary").click();
  await pane.locator("[data-task-pane-delete]").click();
  await expect(pane.locator("[data-task-pane-delete]")).toHaveAttribute(
    "data-task-pane-delete-confirm",
    "",
  );
  await pane.locator("[data-task-pane-delete]").click();
  await expect(page.locator("aside[data-task-pane]")).toHaveCount(0);
  await expect(page.locator(`[data-task-row="${deleteTask.id}"]`)).toHaveCount(0);
  expect((await getTask(server, adminJar, deleteTask.id)).status).toBe(404);

  const moveTask = await createTask(server, adminJar, alpha.id, {
    title: "Move Me",
  });
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await openTaskFromRow(page, moveTask.id);
  await pane.locator("[data-pane-group=fields] > summary").click();
  await pane.locator("[data-task-pane-move-project]").selectOption(beta.id);
  await pane.locator("[data-task-pane-move-submit]").click();
  await expect.poll(async () => queryParam(page, "project")).toBe(beta.id);
  await expect(pane.locator("[data-task-pane-title]")).toHaveValue("Move Me");
  const moved = await getTask(server, adminJar, moveTask.id);
  expect(moved.task?.effectiveProjectId).toBe(beta.id);
  await pane.locator("[data-task-pane-close]").click();
  await selectProject(page, alpha.id);
  await expect(page.locator(`[data-task-row="${moveTask.id}"]`)).toHaveCount(0);

  const viewer = await login(browser, VIEWER_EMAIL, USER_PASSWORD);
  await selectProject(viewer.page, alpha.id);
  await expect(viewer.page.locator("[data-readonly-notice]")).toBeVisible();
  await openTaskFromRow(viewer.page, viewerTask.id);
  const viewerPane = viewer.page.locator("aside[data-task-pane]");
  await expect(viewerPane.locator("[data-task-pane-viewer]")).toBeVisible();
  await expect(viewerPane.locator("[data-task-pane-save]")).toHaveCount(0);
  await expect(viewerPane.locator("[data-task-pane-title]")).toBeDisabled();
  const viewerCookies = await viewer.context.cookies();
  const viewerPatch = await fetch(
    `${server.baseURL}/api/v1/tasks/${viewerTask.id}`,
    {
      method: "PATCH",
      headers: {
        cookie: cookieHeader(viewerCookies),
        "content-type": "application/json",
        origin: server.baseURL,
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ title: "Viewer overwrite", expectedVersion: 1 }),
    },
  );
  expect(viewerPatch.status).toBe(403);
  await viewer.context.close();

  const member = await login(browser, MEMBER_EMAIL, USER_PASSWORD);
  const memberCookies = await member.context.cookies();
  const privateRead = await fetch(
    `${server.baseURL}/api/v1/tasks/${privateTaskId}`,
    { headers: { cookie: cookieHeader(memberCookies) } },
  );
  expect(privateRead.status).toBe(404);
  const privateWrite = await fetch(
    `${server.baseURL}/api/v1/tasks/${privateTaskId}`,
    {
      method: "PATCH",
      headers: {
        cookie: cookieHeader(memberCookies),
        "content-type": "application/json",
        origin: server.baseURL,
      },
      body: JSON.stringify({ title: "Nope", expectedVersion: 1 }),
    },
  );
  expect(privateWrite.status).toBe(404);
  await member.context.close();

  const adminCookies = await adminContext.cookies();
  const cookie = cookieHeader(adminCookies);
  const guardNeighbor = await createTask(server, adminJar, alpha.id, {
    title: "Guard Neighbor",
  });
  const crossOrigin = await fetch(
    `${server.baseURL}/api/v1/tasks/${viewerTask.id}/reorder`,
    {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ afterTaskId: guardNeighbor.id }),
    },
  );
  expect(crossOrigin.status).toBe(403);
  const crossSite = await fetch(
    `${server.baseURL}/api/v1/tasks/${viewerTask.id}`,
    {
      method: "PATCH",
      headers: {
        cookie,
        "content-type": "application/json",
        origin: server.baseURL,
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ title: "Cross site" }),
    },
  );
  expect(crossSite.status).toBe(403);
  const nonJson = await fetch(
    `${server.baseURL}/api/v1/tasks/${viewerTask.id}`,
    {
      method: "PATCH",
      headers: {
        cookie,
        "content-type": "text/plain",
        origin: server.baseURL,
      },
      body: "title=plain",
    },
  );
  expect(nonJson.status).toBe(400);
});

test("6. IME-guarded shortcuts, keyboard navigation, and zero CSP/page errors", async () => {
  const page = adminPage;
  await selectProject(page, alpha.id);
  await createTask(server, adminJar, alpha.id, { title: "Keyboard Task" });
  await page.reload();
  await page.locator("[data-list-toolbar]").waitFor();
  await page.locator("body").click({ position: { x: 4, y: 4 } });

  await page.evaluate(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "b",
        bubbles: true,
        isComposing: true,
      }),
    );
  });
  await page.waitForTimeout(150);
  await expect(page.locator('[data-nav-view="list"]')).toHaveAttribute(
    "aria-current",
    "page",
  );

  await page.evaluate(() => {
    const event = new KeyboardEvent("keydown", { key: "j", bubbles: true });
    Object.defineProperty(event, "keyCode", { value: 229 });
    window.dispatchEvent(event);
  });
  await page.waitForTimeout(150);
  await expect(page.locator(".prood-row-highlight")).toHaveCount(0);

  await page.keyboard.press("b");
  await expect(page.locator('[data-nav-view="board"]')).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.keyboard.press("l");
  await expect(page.locator('[data-nav-view="list"]')).toHaveAttribute(
    "aria-current",
    "page",
  );

  await page.keyboard.press("j");
  await expect(page.locator(".prood-row-highlight")).toHaveCount(1);
  expect(queryParam(page, "task")).not.toBeNull();
  await page.keyboard.press("k");
  await expect(page.locator(".prood-row-highlight")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page.locator("aside[data-task-pane]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("aside[data-task-pane]")).toHaveCount(0);

  await page.keyboard.press("/");
  await expect(page.locator("[data-search-dialog]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-search-dialog]")).not.toBeVisible();

  expect(pageErrors).toEqual([]);
  expect(cspViolations).toEqual([]);
});
