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

const pageErrors: string[] = [];

async function loginBrowser(
  browser: Browser,
  email: string,
  password: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await context.newPage();
  page.on("pageerror", (err) => pageErrors.push(err.message));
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
  workspaceId = (
    await createWorkspace(
      server,
      adminJar,
      "Phase 26 Reuse",
      `p26-reuse-${Date.now().toString(36)}`,
    )
  ).id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Blueprint Source",
    "workspace",
  );
  await createTask(server, adminJar, project.id, { title: "Kickoff Task" });
  const session = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = session.context;
  adminPage = session.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
  expect(pageErrors).toEqual([]);
});

test("clone project dialog previews included/excluded items and creates clone", async () => {
  await adminPage.locator('[data-nav-view="settings"]').click();
  // Reproduce a shell refresh between the press and native click.
  const actions = adminPage.locator('[data-settings-category="actions"]');
  const toggle = adminPage.locator("[data-sidebar-toggle]");
  await actions.hover();
  await adminPage.mouse.down();
  await toggle.evaluate(button => (button as HTMLElement).click());
  await adminPage.mouse.up();
  await expect(adminPage.locator(".prood-workspace-layout")).toHaveAttribute("data-sidebar-collapsed", "true");
  await expect(actions).toHaveAttribute("aria-current", "page");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await adminPage.locator('[data-testid="open-clone-dialog-btn"]').click();

  const dialog = adminPage.locator('[data-testid="clone-project-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-testid="clone-preview-summary"]')).toBeVisible();
  await expect(dialog.locator('[data-testid="reuse-excluded-list"] li').first()).toBeVisible();

  await dialog.locator('[data-testid="clone-name-input"]').fill("Blueprint Clone");
  await dialog.locator('[data-testid="clone-dialog-submit"]').click();
  await expect(dialog).toBeHidden();
  await expect(adminPage.locator(".prood-sidebar")).toContainText("Blueprint Clone");
});

test("template preview, versioning dialog, and new-project template preview work end-to-end", async () => {
  await adminPage.locator('[data-nav-view="settings"]').click();
  await adminPage.locator('[data-settings-category="templates"]').click();

  await adminPage.locator('[data-testid="template-preview-btn"]').click();
  await expect(adminPage.locator('[data-testid="template-save-preview"]')).toBeVisible();
  await expect(adminPage.locator('[data-testid="reuse-excluded-list"]').first()).toBeVisible();

  await adminPage.locator("[data-project-template-name-input]").fill("Launch Kit");
  await adminPage.locator('[data-testid="project-template-visibility"]').selectOption("workspace");
  await adminPage.locator('[data-testid="project-template-change-note"]').fill("Initial v1");
  await adminPage.locator("[data-project-template-submit]").click();

  const tplRow = adminPage.locator("[data-project-template-list] li", { hasText: "Launch Kit" });
  await expect(tplRow).toContainText("v1");

  // Open version history dialog and publish v2
  await tplRow.locator("[data-template-versions-btn]").click();
  const verDialog = adminPage.locator('[data-testid="template-versions-dialog"]');
  await expect(verDialog).toBeVisible();
  await expect(verDialog.locator('[data-testid="template-derived-notice"]')).toBeVisible();

  // Check narrow viewport (375px) layout has zero horizontal overflow
  await adminPage.setViewportSize({ width: 375, height: 812 });
  const overflow = await verDialog.evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1,
  );
  expect(overflow).toBe(false);
  await adminPage.setViewportSize({ width: 1280, height: 800 });

  await verDialog.locator('[data-testid="template-publish-change-note"]').fill("Updated v2");
  await verDialog.locator('[data-testid="template-publish-submit"]').click();
  await expect(verDialog.locator('[data-template-version="2"]')).toBeVisible();
  await expect(verDialog.locator('[data-template-version="2"]')).toContainText("Updated v2");

  await verDialog.getByRole("button", { name: /Close|閉じる/ }).click();
  await expect(verDialog).toBeHidden();

  // New project dialog shows in-place template preview & baseDate picker
  await adminPage.locator("[data-toggle-new-project]").click();
  const select = adminPage.locator("[data-new-project-template]");
  await select.selectOption({ label: "Launch Kit" });
  const preview = adminPage.locator('[data-testid="new-project-template-preview"]');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("v2");
  await preview.locator("[data-new-project-base-date]").fill("2027-03-01");
  await adminPage.locator("[data-new-project-name]").fill("From Launch Kit");
  await adminPage.locator("[data-new-project-submit]").click();
  await expect(adminPage.locator(".prood-sidebar")).toContainText("From Launch Kit");
});
