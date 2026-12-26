import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import type {
  AccessKitStatusResponse,
  CustomFieldDefinitionResponse,
  ProjectDto,
} from "@prood/contracts";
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
let viewerJar: CookieJar;
let workspaceId = "";
let emptyWorkspaceId = "";
let project: ProjectDto;

let adminContext: BrowserContext;
let adminPageA: Page;
let adminPageB: Page;
let viewerContext: BrowserContext;
let viewerPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page, listenConsole = false): Promise<void> {
  await page.exposeBinding("__proodHardening5BcCsp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodHardening5BcCsp?: (m: string) => void }
      ).__proodHardening5BcCsp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
  await page.locator('[data-nav-view="settings"]').waitFor();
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

test.describe("Stage 5B Hardening-5Bc E2E (AccessKit dual, Viewer/SSE CF drafts, Projectless & Multi-tab Profile/OOO)", () => {
  test.beforeAll(async ({ browser }) => {
    server = await startE2EServer({ accessKitMode: "dual" });
    adminJar = await bootstrapAdmin(server);

    const ws = await createWorkspace(
      server,
      adminJar,
      "Hardening 5Bc Workspace",
      `h5bc-${Date.now().toString(36)}`,
    );
    workspaceId = ws.id;

    // Second workspace with ZERO projects to test projectless Profile/OOO rendering
    const emptyWs = await createWorkspace(
      server,
      adminJar,
      "Empty Profile Workspace",
      `h5bc-empty-${Date.now().toString(36)}`,
    );
    emptyWorkspaceId = emptyWs.id;

    project = await createProject(
      server,
      adminJar,
      workspaceId,
      "Hardening 5Bc Project",
      "workspace",
    );

    memberJar = await inviteUser(
      server,
      adminJar,
      workspaceId,
      MEMBER_EMAIL,
      "member",
    );
    viewerJar = await inviteUser(
      server,
      adminJar,
      workspaceId,
      VIEWER_EMAIL,
      "viewer",
    );

    const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
    adminContext = a.context;
    adminPageA = a.page;
    adminPageB = await adminContext.newPage();
    await trackPage(adminPageB, true);

    const v = await loginBrowser(browser, VIEWER_EMAIL, USER_PASSWORD);
    viewerContext = v.context;
    viewerPage = v.page;
  });

  test.afterAll(async () => {
    await adminContext?.close();
    await viewerContext?.close();
    await server?.close();
    expect(cspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("1. AccessKit dual mode enforces UI/API parity with zero mismatches/errors and restricts /api/v1/admin/accesskit/status to instance admins", async () => {
    await adminPageA.goto(
      `/?workspace=${workspaceId}&project=${project.id}&view=list`,
    );
    await expect(
      adminPageA.locator(`[data-project-id="${project.id}"]`),
    ).toBeVisible();

    const adminStatus = await api<AccessKitStatusResponse>(
      server.baseURL,
      "/api/v1/admin/accesskit/status",
      { jar: adminJar },
    );
    expect(adminStatus.status).toBe(200);
    expect(adminStatus.data.mode).toBe("dual");
    expect(adminStatus.data.stats.evaluated).toBeGreaterThan(0);
    expect(adminStatus.data.stats.mismatches).toBe(0);
    expect(adminStatus.data.stats.errors).toBe(0);

    const memberStatus = await api(
      server.baseURL,
      "/api/v1/admin/accesskit/status",
      { jar: memberJar },
    );
    expect(memberStatus.status).toBe(403);

    const viewerStatus = await api(
      server.baseURL,
      "/api/v1/admin/accesskit/status",
      { jar: viewerJar },
    );
    expect(viewerStatus.status).toBe(403);
  });

  test("2. PR 38 Viewer sees read-only Custom Fields and in-progress required Custom Field draft survives live SSE task.created", async () => {
    // Create a required custom field + seed an initial task with value
    const reqCfRes = await api<CustomFieldDefinitionResponse>(
      server.baseURL,
      `/api/v1/projects/${project.id}/custom-fields`,
      {
        method: "POST",
        jar: adminJar,
        json: {
          name: "Required SLA",
          fieldType: "single_select",
          required: true,
          options: [
            { label: "Urgent", color: "red" },
            { label: "Standard", color: "blue" },
          ],
        },
      },
    );
    expect(reqCfRes.status).toBe(201);
    const reqField = reqCfRes.data.field;
    const urgentOpt = reqField.options[0]!;
    const standardOpt = reqField.options[1]!;

    const seeded = await createTask(server, adminJar, project.id, {
      title: "Seeded Custom Field Task",
      customFields: { [reqField.id]: urgentOpt.id },
    });

    const forbidden = await api(server.baseURL, `/api/v1/tasks/${seeded.id}/custom-fields`, {
      method: "PUT", jar: viewerJar,
      json: { expectedTaskVersion: seeded.version, values: { [reqField.id]: standardOpt.id } },
    });
    expect(forbidden.status).toBe(403);

    // A. Viewer read-only enforcement in Settings & Task Pane
    await viewerPage.goto(
      `/?workspace=${workspaceId}&project=${project.id}&view=settings`,
    );
    await viewerPage.locator('[data-settings-category="fields"]').click();
    await viewerPage.locator("[data-settings-custom-fields]").waitFor();
    await expect(viewerPage.locator("[data-cf-create-btn]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-cf-name]")).toHaveCount(0);

    await viewerPage.click('[data-nav-view="list"]');
    await expect(viewerPage.locator("[data-create-task-form]")).toHaveCount(0);
    await viewerPage.click("[data-cf-columns]");
    await expect(viewerPage.locator("[data-cf-new], [data-cf-edit], [data-cf-share]")).toHaveCount(0);
    await viewerPage.locator(`[data-cf-more="${reqField.id}"]`).click();
    await expect(viewerPage.locator("[data-cf-action=delete], [data-cf-action=edit], [data-cf-removed]")).toHaveCount(0);
    await viewerPage.keyboard.press("Escape");
    await viewerPage.locator(`[data-cf-show="${reqField.id}"]`).check();
    await viewerPage.click("[data-cf-apply]");
    await expect(viewerPage.locator("[data-cf-cell]", { hasText: "Urgent" })).toBeVisible();
    await expect(viewerPage.locator("[data-cf-value]")).toHaveCount(0);
    await viewerPage.click("[data-cf-menu-toggle]");
    await expect(viewerPage.locator("[data-cf-action=hide]")).toBeVisible();
    await expect(viewerPage.locator("[data-cf-action=delete], [data-cf-action=edit]")).toHaveCount(0);
    await viewerPage.keyboard.press("Escape");
    await viewerPage
      .locator("[data-task-row]", { hasText: "Seeded Custom Field Task" })
      .locator('[data-list-open-task]')
      .click();
    await viewerPage.locator("[data-pane-group=fields] > summary").click();
    await viewerPage.locator("[data-task-pane-custom-fields]").waitFor();
    await expect(
      viewerPage.locator(`[data-task-cf-input="${reqField.id}"]`),
    ).toBeDisabled();
    await expect(viewerPage.locator("[data-task-cf-save]")).toHaveCount(0);
    await viewerPage.locator("[data-task-pane-close]").click();

    // B. Admin starts drafting a new task + required custom field while live SSE task.created arrives
    await adminPageA.goto(
      `/?workspace=${workspaceId}&project=${project.id}&view=list`,
    );
    await adminPageA.click("[data-cf-columns]");
    await adminPageA.click(`[data-cf-show-now="${reqField.id}"]`);
    await adminPageA.click('[data-list-add]');
    await adminPageA.locator("[data-create-task-form]").waitFor();
    const titleInput = adminPageA.locator("[data-task-title-input]");
    const cfDraftSelect = adminPageA.locator(
      `[data-create-cf-input="${reqField.id}"]`,
    );
    await titleInput.fill("Draft Surviving SSE");
    await cfDraftSelect.selectOption(standardOpt.id);

    // Concurrent external task creation -> SSE task.created re-renders list
    await createTask(server, adminJar, project.id, {
      title: "Concurrent External SSE Task",
      customFields: { [reqField.id]: urgentOpt.id },
    });

    await expect(
      adminPageA.locator("[data-task-row]", {
        hasText: "Concurrent External SSE Task",
      }),
    ).toBeVisible({ timeout: 10_000 });

    // Both task title draft and required custom field draft must survive SSE list update
    await expect(titleInput).toHaveValue("Draft Surviving SSE");
    await expect(cfDraftSelect).toHaveValue(standardOpt.id);

    await adminPageA.locator("[data-create-task-submit]").click();
    await expect(
      adminPageA.locator("[data-task-row]", { hasText: "Draft Surviving SSE" }),
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      adminPageA
        .locator("[data-task-row]", { hasText: "Draft Surviving SSE" })
        .locator(`[data-cf-cell="${reqField.id}"]`),
    ).toContainText("Standard");
  });

  test("3. PR 41 Projectless workspace renders Profile/OOO Settings and multi-tab SSE updates clean tab while preserving dirty draft", async () => {
    // A. Projectless workspace Settings renders and saves Profile/OOO cleanly
    await adminPageA.goto(`/?workspace=${emptyWorkspaceId}&view=settings`);
    await adminPageA.locator('[data-settings-category="profile"]').click();
    await adminPageA.locator("[data-profile-ooo-section]").waitFor();
    await adminPageA
      .locator("[data-profile-title-input]")
      .fill("Projectless Title");
    await adminPageA.locator("[data-profile-save]").click();
    await expect(
      adminPageA.locator("[data-profile-ooo-section]"),
    ).toContainText("Profile updated.");

    // B. Multi-tab SSE live sync in main workspace Settings
    const settingsUrl = `/?workspace=${workspaceId}&project=${project.id}&view=settings`;
    await Promise.all([
      adminPageA.goto(settingsUrl),
      adminPageB.goto(settingsUrl),
    ]);
    // Profile is clickable even in the loading layout. Wait for each tab's
    // project settings before clicking so a layout replacement cannot swallow the click.
    for (const tab of [adminPageA, adminPageB]) {
      await expect(tab.locator("[data-project-general-form]")).toBeVisible();
      const profile = tab.locator('[data-settings-category="profile"]');
      await profile.click();
      await expect(profile).toHaveAttribute("aria-current", "page");
      await expect(tab.locator("[data-profile-ooo-section]")).toBeVisible();
    }

    // Clean Tab A updates live when Tab B saves Profile & OOO
    await adminPageB
      .locator("[data-profile-title-input]")
      .fill("Synced Architect");
    await adminPageB.locator("[data-profile-save]").click();
    await expect(
      adminPageB.locator("[data-profile-ooo-section]"),
    ).toContainText("Profile updated.");

    await expect(adminPageA.locator("[data-profile-title-input]")).toHaveValue(
      "Synced Architect",
      { timeout: 10_000 },
    );

    // Dirty Tab A preserves unsaved edit while Tab B updates OOO over SSE
    await adminPageA
      .locator("[data-profile-title-input]")
      .fill("Unsaved Local Tab A Title");

    await adminPageB.locator("[data-ooo-enabled]").check();
    await adminPageB.locator("[data-ooo-message]").fill("Tab B OOO Notice");
    await adminPageB.locator("[data-ooo-save]").click();
    await expect(
      adminPageB.locator('[data-ooo-status-badge="active"]'),
    ).toBeVisible();

    // Tab A reflects OOO update via SSE without clobbering dirty profile title draft
    await expect(
      adminPageA.locator('[data-ooo-status-badge="active"]'),
    ).toBeVisible({ timeout: 10_000 });
    await expect(adminPageA.locator("[data-ooo-message]")).toHaveValue(
      "Tab B OOO Notice",
    );
    await expect(adminPageA.locator("[data-profile-title-input]")).toHaveValue(
      "Unsaved Local Tab A Title",
    );
  });
});
