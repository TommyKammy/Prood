import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  bootstrapAdmin,
  createProject,
  createWorkspace,
  inviteUser,
  startE2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Phase 30 PR-B: Project Messages tab, Markdown + mention, reply, reaction, pin, convert to task, and Inbox open-message navigation under strict CSP", async ({
  page,
  browser,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  await page.exposeFunction("__recordProodCsp", (detail: string) => {
    cspViolations.push(detail);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const rec = (window as unknown as { __recordProodCsp?: (d: string) => void }).__recordProodCsp;
      rec?.(`${event.violatedDirective}:${event.blockedURI}`);
    });
  });

  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Messages WS", "messages-ws");
    const prj = await createProject(server, adminJar, ws.id, "Launch");
    await inviteUser(server, adminJar, ws.id, MEMBER_EMAIL, "member");

    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${prj.id}&view=messages`);
    await expect(page.locator('[data-testid="project-messages-view"]')).toBeVisible();

    // Post new Markdown message mentioning the invited member
    await page.click("[data-messages-new]");
    await page.fill("[data-messages-composer-title]", "Sprint Kickoff");
    await page.fill("[data-messages-composer-body]", `Hello @${MEMBER_EMAIL}! Review **plan**.`);
    await page.click("[data-messages-composer-submit]");
    await expect(page.locator(".prood-message-detail-title")).toHaveText("Sprint Kickoff");
    await expect(page.locator(".prood-message-detail-card strong")).toHaveText("plan");

    // Reply
    await page.fill("[data-message-reply-body]", "Confirmed!");
    await page.click("[data-message-reply-submit]");
    await expect(page.locator("[data-message-reply]")).toHaveCount(1);

    // Add reaction on message
    await page.click(".prood-message-detail-card [data-reaction-add]");
    await page.click('.prood-message-detail-card [data-reaction-pick="thumbs_up"]');
    await expect(page.locator('.prood-message-detail-card [data-reaction-chip="thumbs_up"]')).toBeVisible();

    // Pin message
    await page.click("[data-message-pin]");
    await expect(page.locator(".prood-message-detail-card .prood-message-pin-badge")).toBeVisible();

    // Convert message to task and open task pane
    await page.click("[data-message-convert]");
    await page.click("[data-message-convert-submit]");
    const openTaskBtn = page.locator("[data-message-open-task]").first();
    await expect(openTaskBtn).toBeVisible();
    await openTaskBtn.click();
    await expect(page.locator("[data-task-pane]")).toBeVisible();

    expect(cspViolations).toEqual([]);

    // Sign in as mentioned member -> open Inbox -> click Open message -> navigates to Messages tab
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await loginPage(memberPage, server.baseURL, MEMBER_EMAIL, USER_PASSWORD);
    await memberPage.goto(`${server.baseURL}/?workspace=${ws.id}&view=inbox`);
    const openMsgBtn = memberPage.locator("[data-inbox-open]").first();
    await expect(openMsgBtn).toBeVisible();
    await openMsgBtn.click();
    await expect(memberPage.locator('[data-testid="project-messages-view"]')).toBeVisible();
    await expect(memberPage.locator(".prood-message-detail-title")).toHaveText("Sprint Kickoff");
    await memberCtx.close();
  } finally {
    await server.close();
  }
});

test("Phase 30 PR-B (T9): browser Back/Forward ?message= history and 390px mobile viewport layout", async ({
  page,
}) => {
  const server = await startE2EServer();
  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Messages History WS", "msg-history-ws");
    const prj = await createProject(server, adminJar, ws.id, "Comms");

    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${prj.id}&view=messages`);
    await expect(page.locator('[data-testid="project-messages-view"]')).toBeVisible();

    // Create message 1
    await page.click("[data-messages-new]");
    await page.fill("[data-messages-composer-title]", "Topic One");
    await page.fill("[data-messages-composer-body]", "First topic body");
    await page.click("[data-messages-composer-submit]");
    await expect(page.locator(".prood-message-detail-title")).toHaveText("Topic One");
    const urlOne = page.url();
    expect(urlOne).toContain("message=");

    // Create message 2
    await page.click("[data-messages-new]");
    await page.fill("[data-messages-composer-title]", "Topic Two");
    await page.fill("[data-messages-composer-body]", "Second topic body");
    await page.click("[data-messages-composer-submit]");
    await expect(page.locator(".prood-message-detail-title")).toHaveText("Topic Two");
    const urlTwo = page.url();
    expect(urlTwo).toContain("message=");
    expect(urlTwo).not.toBe(urlOne);

    // Click Topic One row -> pushes history entry; Back restores Topic Two, Forward restores Topic One
    await page.locator(".prood-message-row", { hasText: "Topic One" }).click();
    await expect(page.locator(".prood-message-detail-title")).toHaveText("Topic One");
    await page.goBack();
    await expect(page.locator(".prood-message-detail-title")).toHaveText("Topic Two");
    await page.goForward();
    await expect(page.locator(".prood-message-detail-title")).toHaveText("Topic One");

    // 390px mobile viewport check: no horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".prood-message-detail-title")).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  } finally {
    await server.close();
  }
});
