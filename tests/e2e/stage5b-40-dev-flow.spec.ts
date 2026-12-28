import { api } from "./helpers.js";
import { createHmac } from "node:crypto";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import type { ProjectDto } from "@prood/contracts";
import {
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
let workspaceId = "";
let project: ProjectDto;
let adminContext: BrowserContext;
let adminPage: Page;
let viewerContext: BrowserContext;
let viewerPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr40Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr40Csp?: (m: string) => void }
      ).__proodPr40Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
    "Stage5B PR40 WS",
    `s5b-40-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;

  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");

  const wsSettingsRes = await fetch(
    `${server.baseURL}/api/v1/workspaces/${workspaceId}/settings`,
    {
      method: "PATCH",
      headers: {
        cookie: adminJar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: (await api<{ settings: { updatedAt: string } }>(
          server.baseURL, `/api/v1/workspaces/${workspaceId}/settings`, { jar: adminJar },
        )).data.settings.updatedAt,
        devProjectsEnabled: true }),
    },
  );
  expect(wsSettingsRes.status).toBe(200);

  project = await createProject(server, adminJar, workspaceId, "Dev Flow Repo");
  const enableDevRes = await fetch(
    `${server.baseURL}/api/v1/projects/${project.id}/dev-settings/enable`,
    {
      method: "POST",
      headers: {
        cookie: adminJar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ prefix: "DFW" }),
    },
  );
  expect(enableDevRes.status).toBe(200);

  await createTask(server, adminJar, project.id, {
    title: "Safari OAuth token refresh race condition",
    description: "Canonical issue tracking concurrent cookie refresh",
  });

  const adminLogin = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = adminLogin.context;
  adminPage = adminLogin.page;

  const viewerLogin = await loginBrowser(browser, VIEWER_EMAIL, USER_PASSWORD);
  viewerContext = viewerLogin.context;
  viewerPage = viewerLogin.page;
});

test.afterAll(async () => {
  await adminContext?.close().catch(() => {});
  await viewerContext?.close().catch(() => {});
  await server?.close().catch(() => {});
});

test("covers Cycles, Triage -> Similar Duplicate Merge, GitHub Webhook setup, and live PR auto-transition E2E", async () => {
  cspViolations.length = 0;
  pageErrors.length = 0;
  consoleErrors.length = 0;

  // Navigate to Dev Flow view
  await adminPage.click('[data-builtin-view-tab="dev-flow"]');
  await adminPage.locator('[data-testid="dev-flow-view"]').waitFor();

  // 1. Cycles tab: create Active Sprint 1
  await adminPage.click('[data-dev-flow-tab="cycles"]');
  await adminPage.locator("[data-cycle-create-form]").waitFor();
  await adminPage.fill("[data-cycle-name-input]", "Sprint Alpha");
  await adminPage.fill("[data-cycle-start-input]", "2026-12-01");
  await adminPage.fill("[data-cycle-end-input]", "2026-12-14");
  await adminPage.selectOption("[data-cycle-status-select]", "active");
  await adminPage.click("[data-cycle-create-submit]");
  await adminPage.locator("[data-cycle-card]").waitFor();
  await expect(adminPage.locator("[data-cycle-card]").first()).toContainText(
    "#1 · Sprint Alpha",
  );

  // 2. Triage tab: create a new pending task & accept into Sprint Alpha (DFW-2)
  await adminPage.click('[data-dev-flow-tab="triage"]');
  await adminPage.fill("[data-triage-create-title]", "Fix webhook status sync");
  await adminPage.click("[data-triage-create-submit]");
  const firstTriageCard = adminPage.locator("[data-triage-item]").first();
  await firstTriageCard.waitFor();
  await expect(firstTriageCard).toContainText("DFW-2");
  await firstTriageCard.locator("[data-triage-accept]").click();
  await expect(adminPage.locator("[data-triage-empty]")).toBeVisible();

  // Create duplicate triage item matching canonical task DFW-1, inspect Similar Issues & merge
  await adminPage.fill(
    "[data-triage-create-title]",
    "OAuth token refresh race condition in Safari tabs",
  );
  await adminPage.click("[data-triage-create-submit]");
  const dupCard = adminPage.locator("[data-triage-item]").first();
  await dupCard.waitFor();
  await dupCard.locator("[data-triage-find-similar]").click();
  const simBox = dupCard.locator("[data-triage-similar-list]");
  await simBox.waitFor();
  await expect(simBox).toContainText("DFW-1");
  await dupCard.locator("[data-triage-merge]").click();
  await expect(adminPage.locator("[data-triage-empty]")).toBeVisible();

  // 3. Webhook tab: configure owner/repo + PR merged -> Done
  const doneStatus = project.statuses.find((s) => s.category === "done")!;
  await adminPage.click('[data-dev-flow-tab="webhook"]');
  await adminPage.locator("[data-gh-webhook-form]").waitFor();
  await adminPage.fill("[data-gh-repo-input]", "acme/dev-flow");
  await adminPage.selectOption("[data-gh-pr-merged-select]", doneStatus.id);
  await adminPage.click("[data-gh-webhook-save]");
  await adminPage.locator("[data-gh-generated-secret]").waitFor();

  const generatedSecret = (
    await adminPage.locator("[data-gh-generated-secret]").textContent()
  )!.trim();
  const webhookPath = (
    await adminPage.locator("[data-gh-webhook-path]").first().textContent()
  )!.trim();

  // 4. Send signed GitHub pull_request merged webhook referencing DFW-2
  const payload = JSON.stringify({
    action: "closed",
    repository: { full_name: "acme/dev-flow" },
    pull_request: {
      number: 55,
      title: "DFW-2 Wire GitHub auto transitions",
      state: "closed",
      merged: true,
      html_url: "https://github.com/acme/dev-flow/pull/55",
      head: { ref: "feat/dfw-2-webhook" },
    },
  });
  const sig = `sha256=${createHmac("sha256", generatedSecret)
    .update(Buffer.from(payload, "utf8"))
    .digest("hex")}`;
  const whRes = await fetch(`${server.baseURL}${webhookPath}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": "e2e-deliv-55",
      "x-hub-signature-256": sig,
    },
    body: payload,
  });
  expect(whRes.status).toBe(200);

  // The webhook moves the task into the Done stage without completing it.
  await adminPage.click('[data-dev-flow-tab="cycles"]');
  await expect(adminPage.locator("[data-cycle-progress-text]").first()).toContainText(
    "0 / 1 completed (0%)",
  );

  // Open DFW-2 from Sprint Alpha task list and verify PR #55 link appears in Task Pane!
  await adminPage.locator("[data-cycle-toggle-tasks]").first().click();
  await adminPage
    .locator("[data-cycle-tasks-panel] button", { hasText: "Fix webhook status sync" })
    .click();
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.locator('[data-task-pane-github-link="pull_request:55"]').waitFor();
  await expect(
    adminPage.locator('[data-task-pane-github-link="pull_request:55"]'),
  ).toContainText("merged");

  const status = adminPage.locator("[data-task-pane-status]");
  const complete = adminPage.locator("[data-task-pane-complete-toggle]");
  await expect(status).toHaveValue(doneStatus.id);
  await expect(complete).toHaveAttribute("aria-pressed", "false");
  await complete.click();
  await expect(complete).toHaveAttribute("aria-pressed", "true");
  await expect(status).toHaveValue(doneStatus.id);
  await adminPage.click("[data-task-pane-close]");
  await adminPage.click('[data-dev-flow-tab="triage"]');
  await adminPage.click('[data-dev-flow-tab="cycles"]');
  await expect(adminPage.locator("[data-cycle-progress-text]").first()).toContainText(
    "1 / 1 completed (100%)",
  );

  // 5. Viewer sees read-only Dev Flow (no triage create form, disabled webhook save)
  await viewerPage.click('[data-builtin-view-tab="dev-flow"]');
  await viewerPage.locator('[data-testid="dev-flow-view"]').waitFor();
  await expect(viewerPage.locator("[data-triage-create-form]")).toHaveCount(0);
  await viewerPage.click('[data-dev-flow-tab="webhook"]');
  await expect(viewerPage.locator("[data-gh-webhook-save]")).toBeDisabled();

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
