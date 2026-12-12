import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  bootstrapAdmin,
  createProject,
  createWorkspace,
  inviteUser,
  MEMBER_EMAIL,
  startE2EServer,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let adminContext: BrowserContext;
let adminPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr41Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr41Csp?: (m: string) => void }
      ).__proodPr41Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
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
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('[data-login-form] button[type="submit"]').click();
  await page.locator('[data-nav-view="settings"]').waitFor();
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  return { context, page };
}

test.describe("Stage 5B PR 41 Profile, Out-of-Office & H2-P1 Delegation (Real Browser)", () => {
  test.beforeAll(async ({ browser }) => {
    server = await startE2EServer({ withAuditWorker: true });
    adminJar = await bootstrapAdmin(server);
    const workspace = await createWorkspace(
      server,
      adminJar,
      "PR41 E2E Workspace",
      "pr41-e2e-ws",
    );
    await inviteUser(server, adminJar, workspace.id, MEMBER_EMAIL, "member");
    await createProject(server, adminJar, workspace.id, "Profile Test Project");
    const logged = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
    adminContext = logged.context;
    adminPage = logged.page;
  });

  test.afterAll(async () => {
    await adminContext?.close();
    await server?.close();
    expect(cspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("edits profile, enables Out-of-Office with H2-P1 delegate, persists across reload, and clears delegation on disable", async () => {
    await adminPage.locator('[data-nav-view="settings"]').click();
    await adminPage.locator('[data-settings-category="profile"]').click();
    await adminPage.locator("[data-profile-ooo-section]").waitFor();

    // 1. Update My Profile & persist across reload
    await adminPage.locator("[data-profile-display-name]").fill("Admin Lead");
    await adminPage.locator("[data-profile-title-input]").fill("VP of Engineering");
    await adminPage.locator("[data-profile-department]").fill("Platform");
    await adminPage.locator("[data-profile-timezone]").fill("Asia/Tokyo");
    await adminPage.locator('[data-profile-avatar-color="emerald"]').click();
    await adminPage.locator("[data-profile-save]").click();

    await expect(adminPage.locator("[data-profile-ooo-section]")).toContainText(
      "Profile updated.",
    );

    await adminPage.reload();
    await adminPage.locator('[data-nav-view="settings"]').click();
    await adminPage.locator('[data-settings-category="profile"]').click();
    await expect(adminPage.locator("[data-profile-display-name]")).toHaveValue(
      "Admin Lead",
    );
    await expect(adminPage.locator("[data-profile-title-input]")).toHaveValue(
      "VP of Engineering",
    );
    await expect(
      adminPage.locator('[data-profile-avatar-color="emerald"]'),
    ).toHaveAttribute("aria-checked", "true");

    // 2. Enable Out-of-Office + pick member as H2-P1 approval delegate
    await adminPage.locator("[data-ooo-enabled]").check();
    await adminPage.locator("[data-ooo-message]").fill("Travelling this week");
    const delegateOption = adminPage
      .locator('[data-ooo-delegate-select] option[value^="usr_"]')
      .first();
    const delegateId = await delegateOption.getAttribute("value");
    expect(delegateId).toBeTruthy();
    await adminPage.locator("[data-ooo-delegate-select]").selectOption(delegateId!);
    await adminPage.locator("[data-ooo-save]").click();

    await expect(
      adminPage.locator('[data-ooo-status-badge="active"]'),
    ).toBeVisible();
    await adminPage.locator('[data-settings-category="approvals"]').click();
    await expect(
      adminPage.locator('[data-approval-delegations-section] [data-delegations-granted]'),
    ).toContainText("Active");
    await adminPage.locator('[data-settings-category="admin"]').click();
    await expect(
      adminPage.locator("[data-ws-member-ooo]"),
    ).toBeVisible();

    // 3. Disable Out-of-Office and verify linked H2-P1 delegation revokes & OOO badge clears
    await adminPage.locator('[data-settings-category="profile"]').click();
    await adminPage.locator("[data-ooo-enabled]").uncheck();
    await adminPage.locator("[data-ooo-save]").click();

    await expect(
      adminPage.locator('[data-ooo-status-badge="off"]'),
    ).toBeVisible();
    await adminPage.locator('[data-settings-category="approvals"]').click();
    await expect(
      adminPage.locator('[data-approval-delegations-section] [data-delegations-granted]'),
    ).toContainText("Revoked");
    await adminPage.locator('[data-settings-category="admin"]').click();
    await expect(adminPage.locator("[data-ws-member-ooo]")).toHaveCount(0);
  });
});
