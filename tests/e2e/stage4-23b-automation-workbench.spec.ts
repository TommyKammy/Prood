import {
  expect,
  test,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { ProjectDto } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let workspaceId: string;
let project: ProjectDto;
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
          __proodAutoCsp?: (message: string) => void;
        }
      ).__proodAutoCsp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
  await page.exposeBinding("__proodAutoCsp", (_source, message: string) => {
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

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, adminJar, "Auto 23b WS", "auto-23b-ws");
  workspaceId = ws.id;
  await inviteUser(
    server,
    adminJar,
    workspaceId,
    MEMBER_EMAIL,
    "member",
  );
  project = await createProject(server, adminJar, workspaceId, "Auto 23b");
  await createTask(server, adminJar, project.id, {
    title: "Release checklist task",
    statusId: project.statuses[0]!.id,
  });

  adminContext = await browser.newContext({ baseURL: server.baseURL });
  memberContext = await browser.newContext({ baseURL: server.baseURL });
  adminPage = await login(adminContext, ADMIN_EMAIL, ADMIN_PASSWORD);
  memberPage = await login(memberContext, MEMBER_EMAIL, USER_PASSWORD);
  // Clear expected unauthenticated /api/v1/me 401 console logs from initial login page load
  consoleErrors.length = 0;
});

test.afterAll(async () => {
  await adminContext?.close();
  await memberContext?.close();
  await server?.close();
});

test("fetches the project task list only on views that display it", async () => {
  const target = await createProject(server, adminJar, workspaceId, "PERF-3");
  const existing = await createTask(server, adminJar, target.id, { title: "Release checklist task" });
  const page = await adminContext.newPage();
  trackPage(page);
  const requests: string[] = [];
  page.on("request", request => {
    if (request.method() === "GET" &&
        new URL(request.url()).pathname === `/api/v1/projects/${target.id}/tasks`) {
      requests.push(request.url());
    }
  });
  try {
    await page.goto(`/?workspace=${workspaceId}&project=${target.id}&view=automation`);
    await expect(page.getByTestId("automation-rule-form")).toBeVisible();
    await page.locator('[data-builtin-view-tab="dashboard"]').click();
    await expect(page.locator("[data-dashboard-grid]")).toBeVisible();
    expect(requests).toHaveLength(0);

    await page.locator('[data-builtin-view-tab="list"]').click();
    await expect(page.locator("[data-task-row]").first()).toContainText("Release checklist task");
    const loaded = requests.length;
    expect(loaded).toBeGreaterThan(0);
    await page.locator('[data-builtin-view-tab="automation"]').click();
    await expect(page.getByTestId("automation-rule-form")).toBeVisible();
    await createTask(server, adminJar, target.id, { title: "Added while viewing automation" });
    // A selected task retained in a shared link must not start a hidden pane.
    await page.goto(`/?workspace=${workspaceId}&project=${target.id}&view=automation&task=${existing.id}`);
    await expect(page.getByTestId("automation-rule-form")).toBeVisible();
    await expect(page.locator('[data-builtin-view-tab="board"]')).toBeVisible();
    await expect(page.locator("[data-task-pane]")).toHaveCount(0);
    expect(requests).toHaveLength(loaded);
    await page.locator('[data-builtin-view-tab="board"]').click();
    await expect(page.getByText("Added while viewing automation", { exact: true }).first()).toBeVisible();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue(existing.title);
    expect(requests.length).toBeGreaterThan(loaded);
  } finally {
    await page.close();
  }
});

test("loads Automation Studio lazily inside the Project Workbench tab without shell.js contamination", async () => {
  const loadedScriptUrls: string[] = [];
  adminPage.on("response", (res) => {
    if (res.url().endsWith(".js")) {
      loadedScriptUrls.push(res.url());
    }
  });

  await adminPage.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await adminPage.locator('[data-builtin-view-tab="automation"]').waitFor();

  // Eager shell must not include legacy standalone studio bundle
  expect(
    loadedScriptUrls.some((u) => u.includes("/automation/studio.js")),
  ).toBe(false);

  // Switch to built-in Automation tab in Project Workbench
  await adminPage.locator('[data-builtin-view-tab="automation"]').click();
  await adminPage.getByTestId("automation-studio").waitFor();
  await adminPage.getByTestId("automation-rule-form").waitFor();

  // Build a compound rule: manual trigger + status change + comment + subtask + new note
  await adminPage.getByTestId("automation-rule-name").fill("workbench_compound");
  await adminPage.getByTestId("automation-when").selectOption("manual");
  await adminPage
    .getByTestId("automation-action-value")
    .selectOption(project.statuses[1]!.id);

  await adminPage.getByTestId("automation-add-comment").click();
  await adminPage
    .getByTestId("automation-compound-comment-body-0")
    .fill("Compound comment from Workbench");

  await adminPage.getByTestId("automation-add-subtask").click();
  await adminPage
    .getByTestId("automation-compound-subtask-title-1")
    .fill("Compound follow-up subtask");

  await adminPage.getByTestId("automation-add-note").click();
  await adminPage
    .getByTestId("automation-compound-note-title-2")
    .fill("Compound handoff note");
  await adminPage
    .getByTestId("automation-compound-note-body-2")
    .fill("Created separately without overwriting existing notes.");

  // Run dry-run & Phase 9/10 preview
  await adminPage.getByTestId("automation-btn-preview").click();
  await expect(adminPage.getByTestId("automation-status")).toContainText(
    "Dry-run and pre-publish review ready.",
  );
  await expect(
    adminPage.getByTestId("automation-dry-run-zero-writes"),
  ).toBeVisible();
  await expect(
    adminPage.getByTestId("automation-sim-action-add_comment"),
  ).toBeVisible();
  await expect(
    adminPage.getByTestId("automation-sim-action-create_subtask"),
  ).toBeVisible();
  await expect(
    adminPage.getByTestId("automation-sim-action-create_note"),
  ).toBeVisible();
  await expect(adminPage.getByTestId("automation-grants-status")).toContainText(
    "HTTP grants ready",
  );

  // Publish rule
  await adminPage.getByTestId("automation-btn-publish").click();
  await expect(adminPage.getByTestId("automation-status")).toContainText(
    "Published workbench_compound (revision 1).",
  );
  await expect(
    adminPage.getByTestId("automation-rule-item-workbench_compound"),
  ).toBeVisible();
  await adminPage.getByTestId("automation-history-toggle").click();
  const history = adminPage.getByTestId("automation-history-list");
  await expect(history.locator('[title="automation.rule.publish"]').first()).toHaveText("Rule published");
  await adminPage.getByTestId("automation-history-toggle").click();

  // Verify Light & Dark theme switch works with zero CSP violations
  const themeBtn = adminPage.locator("[data-theme-toggle]");
  if (await themeBtn.count()) {
    await themeBtn.first().click();
    await expect(adminPage.locator("html")).toHaveAttribute("data-theme", "dark");
    await themeBtn.first().click();
    await expect(adminPage.locator("html")).toHaveAttribute("data-theme", "light");
  }
});

test("keeps the draft while exploring history and invalidates outdated test results", async () => {
  const control = (name: string) => adminPage.getByTestId("automation-" + name);
  await control("new-rule").click();
  await expect(control("rule-name")).toBeFocused();
  await expect(control("history-panel")).toHaveCount(0);
  await expect(control("review-panels")).toHaveCount(0);
  await expect(control("http-enabled")).toBeHidden();
  await expect(control("btn-stop")).toBeHidden();
  await control("rule-name").fill("draft_check");
  await control("to").selectOption(project.statuses[1]!.id);
  await expect(control("summary")).toContainText(project.statuses[1]!.name);
  await control("when").focus();
  await control("when").selectOption("manual");
  await expect(control("when")).toBeFocused();
  await expect(control("summary")).toContainText("Manual run");
  await control("add-comment").click();
  const comment = control("compound-comment-body-0");
  await expect(comment).toBeFocused();
  await comment.fill("Draft comment");
  await control("rule-form").locator("summary").click();
  await control("http-enabled").check();
  await control("http-url").fill("https://example.org/example");
  await expect(control("summary")).not.toContainText("example.org");

  await control("history-toggle").click();
  await expect(control("rule-form")).toHaveCount(0);
  await expect(control("history-list")).toContainText("Rule published");
  await control("history-task-filter").selectOption({ index: 1 });
  await expect(control("history-list")).toContainText("Release checklist task");
  await expect(control("history-list")).not.toContainText("Rule published");
  await control("history-toggle").click();

  await expect(control("rule-name")).toHaveValue("draft_check");
  await expect(comment).toHaveValue("Draft comment");
  await expect(control("http-url")).toBeVisible();
  await expect(control("http-url")).toHaveValue("https://example.org/example");
  await control("http-enabled").uncheck();
  await control("btn-preview").click();
  await expect(control("dry-run-panel")).toBeVisible();
  await comment.fill("Edited after preview");
  await expect(control("dry-run-panel")).toHaveCount(0);
  await expect(control("status")).toBeEmpty();
});

test("/automation/studio opens directly inside the Workbench Automation tab", async () => {
  await adminPage.goto(
    `/automation/studio?workspace=${workspaceId}&project=${project.id}`,
  );
  await adminPage.getByTestId("automation-studio").waitFor();
  await expect(
    adminPage.getByTestId("automation-rule-item-workbench_compound"),
  ).toBeVisible();
});

test("non-manager member sees read-only Automation Studio without publish controls or operator link", async () => {
  await memberPage.goto(
    `/?workspace=${workspaceId}&project=${project.id}&view=automation`,
  );
  await memberPage.getByTestId("automation-studio").waitFor();
  await expect(memberPage.getByTestId("automation-btn-publish")).toHaveCount(0);
  await expect(memberPage.getByTestId("automation-btn-stop")).toHaveCount(0);
  await expect(memberPage.getByTestId("automation-operator-link")).toHaveCount(0);
  await expect(
    memberPage.getByTestId("automation-rule-item-workbench_compound"),
  ).toBeVisible();

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
