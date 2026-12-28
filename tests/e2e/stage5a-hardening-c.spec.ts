import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { MeResponse, ProjectDto } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  MEMBER_EMAIL,
  startE2EServer,
  USER_PASSWORD,
  VIEWER_EMAIL,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let memberJar: CookieJar;
let workspaceId = "";
let memberUserId = "";
let project: ProjectDto;

let adminContext: BrowserContext;
let adminPageA: Page;
let adminPageB: Page;
let viewerContext: BrowserContext;
let viewerPage: Page;
let memberContext: BrowserContext;
let memberPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page, listenConsole = false): Promise<void> {
  await page.exposeBinding("__proodHardening5AcCsp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodHardening5AcCsp?: (m: string) => void }
      ).__proodHardening5AcCsp?.(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  if (listenConsole) {
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
  }
}

async function loginPageInContext(
  context: BrowserContext,
  email: string,
  password: string,
): Promise<Page> {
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
  return page;
}

async function loginBrowser(
  browser: Browser,
  email: string,
  password: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await loginPageInContext(context, email, password);
  return { context, page };
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(
    server,
    adminJar,
    "Hardening 5Ac Workspace",
    `h5ac-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Hardening 5Ac Project",
    "workspace",
  );

  await createTask(server, adminJar, project.id, {
    title: "Baseline Hardening Task",
    dueOn: "2026-12-10",
  });
  await createTask(server, adminJar, project.id, {
    title: "Recurring Sync Task",
    dueOn: "2026-12-11",
  });

  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");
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
  expect(meMember.status).toBe(200);
  memberUserId = meMember.data.user.id;

  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPageA = a.page;
  adminPageB = await adminContext.newPage();
  await trackPage(adminPageB, true);

  const v = await loginBrowser(browser, VIEWER_EMAIL, USER_PASSWORD);
  viewerContext = v.context;
  viewerPage = v.page;

  const m = await loginBrowser(browser, MEMBER_EMAIL, USER_PASSWORD);
  memberContext = m.context;
  memberPage = m.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await viewerContext?.close();
  await memberContext?.close();
  await server?.close();
  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("1. Viewer has strict read-only UI across PR 33-36 (CSV, Recurrence, Templates & Project lifecycle)", async () => {
  await viewerPage.goto(
    `/?workspace=${workspaceId}&project=${project.id}&view=list`,
  );
  await expect(
    viewerPage.locator(`[data-project-id="${project.id}"]`),
  ).toBeVisible();

  await viewerPage.click('[data-list-tool="options"]');
  await expect(viewerPage.locator("[data-list-csv-export]")).toBeVisible();
  await expect(viewerPage.locator("[data-list-csv-import]")).toHaveCount(0);
  await expect(
    viewerPage.locator("[data-list-csv-import-input]"),
  ).toHaveCount(0);

  await viewerPage
    .locator("[data-task-row]", { hasText: "Baseline Hardening Task" })
    .locator('[data-list-open-task]')
    .click();
  await viewerPage.locator("[data-task-pane]").waitFor();
  await expect(
    viewerPage.locator("[data-recurrence-frequency]"),
  ).toBeDisabled();
  await expect(viewerPage.locator("[data-recurrence-save]")).toHaveCount(0);
  await expect(viewerPage.locator("[data-recurrence-delete]")).toHaveCount(0);
  await viewerPage.locator("[data-task-pane-close]").click();

  await viewerPage.click('[data-nav-view="settings"]');
  await viewerPage.locator('[data-settings-category="development"]').click();
  await viewerPage.locator("[data-workspace-settings-form]").waitFor();
  await viewerPage.locator('[data-settings-category="templates"]').click();
  await viewerPage.locator("[data-settings-templates]").waitFor();
  await expect(viewerPage.locator("[data-task-template-form]")).toHaveCount(0);
  await expect(viewerPage.locator("[data-project-template-form]")).toHaveCount(
    0,
  );
  await expect(viewerPage.locator("[data-proj-archive-btn]")).toHaveCount(0);
  await expect(viewerPage.locator("[data-proj-delete-btn]")).toHaveCount(0);
});

test("2. Live UI-01 demotion to viewer discards dirty Stage 5A recurrence draft cleanly via SSE", async () => {
  await memberPage.goto(
    `/?workspace=${workspaceId}&project=${project.id}&view=list`,
  );
  await expect(
    memberPage.locator(`[data-project-id="${project.id}"]`),
  ).toBeVisible();

  await memberPage
    .locator("[data-task-row]", { hasText: "Baseline Hardening Task" })
    .locator('[data-list-open-task]')
    .click();
  const pane = memberPage.locator("[data-task-pane]");
  await pane.waitFor();

  await pane.locator("[data-pane-group=fields] > summary").click();
  const freqSelect = pane.locator("[data-recurrence-frequency]");
  await expect(freqSelect).toBeEnabled();
  await freqSelect.selectOption("daily");
  await expect(freqSelect).toHaveValue("daily");
  await expect(pane.locator("[data-recurrence-discard]")).toBeVisible();

  const demoteRes = await api(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/members/${memberUserId}`,
    {
      method: "PATCH",
      jar: adminJar,
      json: { expectedMembershipVersion: (await api<{members: {userId: string; membershipVersion: string}[]}>(
        server.baseURL, `/api/v1/workspaces/${workspaceId}/members`, { jar: adminJar },
      )).data.members.find(m => m.userId === memberUserId)!.membershipVersion, role: "viewer" },
    },
  );
  expect(demoteRes.status).toBe(200);

  await expect(pane.locator("[data-task-pane-viewer]")).toBeVisible({
    timeout: 10_000,
  });
  await expect(freqSelect).toBeDisabled();
  await expect(freqSelect).toHaveValue("none");
  await expect(pane.locator("[data-recurrence-save]")).toHaveCount(0);
  await expect(pane.locator("[data-recurrence-discard]")).toHaveCount(0);

  await pane.locator("[data-task-pane-close]").click();
  await expect(pane).toHaveCount(0);
});

test("3. Settings template deletion & multi-tab SSE updates (templates, CSV Timeline sync, recurrence spawn without full-page reload)", async () => {
  const settingsUrl = `/?workspace=${workspaceId}&project=${project.id}&view=settings`;
  await Promise.all([
    adminPageA.goto(settingsUrl),
    adminPageB.goto(settingsUrl),
  ]);
  await adminPageA.locator('[data-settings-category="templates"]').click();
  await adminPageB.locator('[data-settings-category="templates"]').click();
  await adminPageA.locator("[data-task-template-form]").waitFor();
  await adminPageB.locator("[data-task-template-item]").waitFor({
    state: "detached",
  });

  // 3a) Tab A creates and deletes a task template; Tab B reflects both changes live via SSE
  await adminPageA.fill(
    "[data-task-template-name-input]",
    "Hardening SSE Template",
  );
  await adminPageA.fill(
    "[data-task-template-title-input]",
    "SSE Template Task Title",
  );
  await adminPageA.click("[data-task-template-submit]");

  await expect(
    adminPageB
      .locator("[data-task-template-item]")
      .filter({ hasText: "Hardening SSE Template" }),
  ).toBeVisible({ timeout: 10_000 });

  await adminPageA
    .locator("[data-task-template-item]", {
      hasText: "Hardening SSE Template",
    })
    .locator("[data-delete-task-template]")
    .click();

  await expect(
    adminPageA
      .locator("[data-task-template-item]")
      .filter({ hasText: "Hardening SSE Template" }),
  ).toHaveCount(0);
  await expect(
    adminPageB
      .locator("[data-task-template-item]")
      .filter({ hasText: "Hardening SSE Template" }),
  ).toHaveCount(0, { timeout: 10_000 });

  // 3b) Tab A imports CSV; Tab B's Timeline view renders the imported row live via SSE
  await adminPageB.goto(
    `/?workspace=${workspaceId}&project=${project.id}&view=timeline`,
  );
  await adminPageB.locator("[data-timeline-scroller]").waitFor();

  await adminPageA.click('[data-nav-view="list"]');
  await adminPageA.locator("[data-list-csv-import-input]").waitFor({
    state: "attached",
  });
  const todoStatusName = project.statuses[0]!.name;
  await adminPageA.locator("[data-list-csv-import-input]").setInputFiles({
    name: "timeline-sse.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      `title,status,start_on,due_on,task_kind,progress\nCSV Timeline Task,${todoStatusName},2026-12-08,2026-12-12,task,35\n`,
    ),
  });
  await expect(adminPageA.locator("[data-list-csv-notice]")).toBeVisible();
  await expect(
    adminPageB
      .locator("[data-timeline-row]")
      .filter({ hasText: "CSV Timeline Task" }),
  ).toBeVisible({ timeout: 10_000 });

  // 3c) Tab A sets recurrence and completes task; Tab B receives spawned task in List without full-page reload
  await adminPageB.click('[data-nav-view="list"]');
  await expect(
    adminPageB.locator("[data-task-row]", { hasText: "Recurring Sync Task" }),
  ).toHaveCount(1);
  await adminPageB.evaluate(() => {
    (
      window as unknown as { __proodHardeningReloadCheck?: boolean }
    ).__proodHardeningReloadCheck = true;
  });

  await adminPageA
    .locator("[data-task-row]", { hasText: "Recurring Sync Task" })
    .locator('[data-list-open-task]')
    .click();
  await adminPageA.locator("[data-task-pane]").waitFor();
  await adminPageA.locator("[data-pane-group=fields] > summary").click();
  await adminPageA.locator("[data-recurrence-frequency]").selectOption("daily");
  await adminPageA.locator("[data-recurrence-interval]").fill("1");
  await adminPageA.locator("[data-recurrence-save]").click();
  await expect(adminPageA.locator("[data-recurrence-notice]")).toBeVisible();

  await adminPageA.locator("[data-task-pane-complete-toggle]").click();
  await expect(adminPageA.locator("[data-task-pane-complete-toggle]")).toHaveAttribute("aria-pressed", "true");

  await expect(
    adminPageB.locator("[data-task-row]", { hasText: "Recurring Sync Task" }),
  ).toHaveCount(2, { timeout: 10_000 });
  const survivedWithoutReload = await adminPageB.evaluate(
    () =>
      (window as unknown as { __proodHardeningReloadCheck?: boolean })
        .__proodHardeningReloadCheck === true,
  );
  expect(survivedWithoutReload).toBe(true);
});
