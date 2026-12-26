import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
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
// WebKit's Playwright screenshot preparation injects an inline "body {}"
// before afterAll checks these shared pages. Keep strict CSP reporting intact.
test.use({
  screenshot: async ({ browserName, screenshot }, use) => {
    await use(browserName === "webkit" ? "off" : screenshot);
  },
});

let server: E2EServer;
let adminJar: CookieJar;
let memberJar: CookieJar;
let workspaceId = "";
let projectId = "";
let adminTaskId = "";
let memberTaskId = "";
let adminContext: BrowserContext;
let adminPage: Page;
let viewerContext: BrowserContext;
let viewerPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr47Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr47Csp?: (m: string) => void }
      ).__proodPr47Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
  await page.locator("[data-list-toolbar]").waitFor();
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  return { context, page };
}

test.describe("Stage 5C PR 47 Deferred UI Completion (Real Browser)", () => {
  test.beforeAll(async ({ browser }) => {
    server = await startE2EServer();
    adminJar = await bootstrapAdmin(server);
    const workspace = await createWorkspace(
      server,
      adminJar,
      "PR47 Deferred UI WS",
      "pr47-ui-ws",
    );
    workspaceId = workspace.id;
    memberJar = await inviteUser(server, adminJar, workspaceId, MEMBER_EMAIL, "member");
    await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");
    const project = await createProject(server, adminJar, workspaceId, "Deferred UI Project");
    projectId = project.id;

    // Create tasks by two different authors so createdBy filter is testable end-to-end
    const tAdmin = await createTask(server, adminJar, projectId, {
      title: "Admin Authored Task",
      dueOn: "2026-12-20",
    });
    adminTaskId = tAdmin.id;
    const tMember = await createTask(server, memberJar, projectId, {
      title: "Member Authored Task",
    });
    memberTaskId = tMember.id;

    const adminLogged = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
    adminContext = adminLogged.context;
    adminPage = adminLogged.page;

    const viewerLogged = await loginBrowser(browser, VIEWER_EMAIL, USER_PASSWORD);
    viewerContext = viewerLogged.context;
    viewerPage = viewerLogged.page;
  });

  test.afterAll(async () => {
    await adminContext?.close();
    await viewerContext?.close();
    await server?.close();
    expect(cspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("triggers @mention autocomplete in TimelineKit composer with IME guard and delivers notification", async () => {
    await adminPage.locator(`[data-task-row="${adminTaskId}"] [data-list-open-task]`).click();
    await adminPage.locator("aside[data-task-pane]").waitFor();

    const timeline = adminPage.locator("aside[data-task-pane] timeline-kit");
    await timeline.locator("[data-comment-mode=markdown]").click();
    const composer = timeline.locator("[part~='composer'] textarea");
    await expect(composer).toBeVisible({ timeout: 10_000 });

    // Japanese IME composition must not open mention candidates mid-composition
    await composer.evaluate((node) => {
      const ta = node as HTMLTextAreaElement;
      ta.focus();
      ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "あ" }));
      ta.value = "確認 @e2e";
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    });
    await expect(
      adminPage.locator("[data-task-pane-mention-host] [data-mention-popover]"),
    ).toBeHidden();

    // A form submission during composition must not post the incomplete mention.
    await composer.evaluate((el: HTMLTextAreaElement) => el.form!.requestSubmit());
    await expect(composer).toHaveValue("確認 @e2e");
    await expect(timeline.locator("[part~='comment']")).toHaveCount(0);

    // Ending composition opens mention candidates for "@e2e"
    await composer.evaluate((node) => {
      const ta = node as HTMLTextAreaElement;
      ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "確認 @e2e" }));
    });
    const popover = adminPage.locator(
      "[data-task-pane-mention-host] [data-mention-popover]",
    );
    await expect(popover).toBeVisible();
    const memberOption = popover.locator(`[data-mention-option="${MEMBER_EMAIL}"]`);
    await expect(memberOption).toBeVisible();

    // Select candidate via mousedown/click and post comment
    await memberOption.click();
    await expect(popover).toBeHidden();
    await expect(composer).toHaveValue(new RegExp(`確認 @${MEMBER_EMAIL}`));

    await expect(adminPage.locator("[data-task-pane-mention-host]")).toHaveCount(1);
    await composer.press("ControlOrMeta+z");
    await expect(composer).toHaveValue("確認 @e2e");
    // Undo restores the previously selected token. Narrow it to this member.
    await composer.press("ArrowRight");
    await composer.pressSequentially("-m");
    await expect(memberOption).toBeVisible();
    await composer.press("Enter");
    await expect(composer).toHaveValue(new RegExp(`確認 @${MEMBER_EMAIL}`));
    await timeline.locator("[part~='submit-button']").click();
    await expect(timeline.locator("[part~='comment']")).toHaveCount(1, {
      timeout: 10_000,
    });

    // Verify mention inbox item reached member
    const inboxRes = await api<{ items: Array<{ kind: string; taskId: string }> }>(
      server.baseURL,
      `/api/v1/workspaces/${workspaceId}/inbox`,
      { jar: memberJar },
    );
    expect(inboxRes.status).toBe(200);
    expect(
      inboxRes.data.items.some(
        (item) => item.kind === "mention" && item.taskId === adminTaskId,
      ),
    ).toBe(true);

    await adminPage.locator("[data-task-pane-close]").click();
  });

  test("edits and clears List startOn inline with dueOn validation and reload persistence", async () => {
    // Reject startOn > dueOn without persisting
    await adminPage.locator(`[data-inline-edit-start="${adminTaskId}"]`).click();
    const invalidInput = adminPage.locator(`[data-inline-start-input="${adminTaskId}"]`);
    await invalidInput.fill("2026-12-28");
    await expect(adminPage.locator("[data-list-mutation-error]")).toBeVisible();

    // Accept valid startOn <= dueOn and reload
    await adminPage.locator(`[data-inline-edit-start="${adminTaskId}"]`).click();
    const validInput = adminPage.locator(`[data-inline-start-input="${adminTaskId}"]`);
    await validInput.fill("2026-12-09");
    await expect(
      adminPage.locator(`[data-task-row="${adminTaskId}"] [data-task-start="2026-12-09"]`),
    ).toBeVisible();

    await adminPage.reload();
    await adminPage.locator("[data-list-toolbar]").waitFor();
    await expect(
      adminPage.locator(`[data-task-row="${adminTaskId}"] [data-task-start="2026-12-09"]`),
    ).toBeVisible();

    // Leaving either control restores the trigger in the same cell without saving.
    const startCell = adminPage.locator(`[data-task-row="${adminTaskId}"] [data-task-start="2026-12-09"]`);
    const trigger = startCell.locator("[data-inline-edit-start]");
    for (const control of ["[data-inline-start-input]", "[data-inline-clear-start]"]) {
      await trigger.click();
      const editor = startCell.locator(control);
      await editor.focus();
      await editor.blur();
      await expect(trigger).toBeVisible();
      await expect(startCell.locator("[data-inline-start-input]")).toHaveCount(0);
    }

    // Clear startOn inline
    await adminPage.locator(`[data-inline-edit-start="${adminTaskId}"]`).click();
    await adminPage.locator(`[data-inline-clear-start="${adminTaskId}"]`).click();
    await expect(
      adminPage.locator(`[data-task-row="${adminTaskId}"] [data-task-start=""]`),
    ).toBeVisible();
  });

  test("filters by createdBy, reorders columns, toggles subGroupBy/showEmptyGroups, creates/edits tab icon, and enforces Viewer readonly", async () => {
    // 1. createdBy filter dropdown narrows visible tasks and clears via chip
    await adminPage.click('[data-list-tool="filter"]');
    await adminPage.click("[data-filter-add]");
    await adminPage.click('[data-filter-choice="createdBy"]');
    const createdByFilter = adminPage.locator('[data-task-filter="createdBy"]');
    await createdByFilter.selectOption("me");
    await adminPage.click('[data-list-apply]');
    await expect(adminPage.locator(`[data-task-row="${adminTaskId}"]`)).toBeVisible();
    await expect(adminPage.locator(`[data-task-row="${memberTaskId}"]`)).toHaveCount(0);
    await adminPage.click('[data-list-tool="filter"]');
    await expect(adminPage.locator('[data-filter-chip="createdBy"]')).toBeVisible();
    await adminPage.locator('[data-filter-chip="createdBy"]').click();
    await expect(adminPage.locator(`[data-task-row="${memberTaskId}"]`)).toBeVisible();

    // 2. Reorder List columns, enable subGroupBy="status", disable showEmptyGroups, create custom tab with icon "rocket"
    await adminPage.locator("[data-list-columns-toggle]").click();
    await adminPage.locator('[data-list-column-move-up="dueOn"]').click();
    await adminPage.locator('[data-list-column-move-up="dueOn"]').click();
    await adminPage.locator("[data-list-columns-toggle]").click();

    const reorderedColumnOrder = await adminPage
      .locator("[data-list-col-header]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-list-col-header")));
    expect(reorderedColumnOrder.indexOf("dueOn")).toBeLessThan(
      reorderedColumnOrder.indexOf("startOn"),
    );

    await adminPage.click('[data-list-tool="group"]');
    await adminPage.locator("[data-list-subgroup-by]").selectOption("status");
    await adminPage.locator("[data-list-show-empty-groups]").uncheck();

    await adminPage.locator("[data-add-view-tab]").click();
    await adminPage.locator("[data-view-tab-name-input]").fill("Focus List");
    await adminPage.locator("[data-view-tab-icon-select]").selectOption("rocket");
    await adminPage.locator("[data-view-tab-submit]").click();

    const customTab = adminPage.locator("[data-custom-view-tab]", { hasText: "Focus List" });
    await expect(customTab).toBeVisible();
    await expect(customTab.locator('[data-view-tab-icon="rocket"]')).toBeVisible();
    const tabId = (await customTab.getAttribute("data-custom-view-tab"))!;

    // Select custom tab so layout persists, reload, and verify columnOrder + icon + subGroupBy + showEmptyGroups persisted
    await customTab.click();
    await adminPage.reload();
    await adminPage.locator(`[data-custom-view-tab="${tabId}"]`).click();
    await expect(
      adminPage.locator(`[data-custom-view-tab="${tabId}"] [data-view-tab-icon="rocket"]`),
    ).toBeVisible();
    await expect(adminPage.locator("[data-list-subgroup-by]")).toHaveValue("status");
    await expect(adminPage.locator("[data-list-show-empty-groups]")).not.toBeChecked();
    const reloadedColumnOrder = await adminPage
      .locator("[data-list-col-header]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-list-col-header")));
    expect(reloadedColumnOrder).toEqual(reorderedColumnOrder);

    // Edit tab icon from rocket -> star
    await adminPage.locator(`[data-tab-options="${tabId}"]`).click();
    await adminPage.locator(`[data-rename-view-tab="${tabId}"]`).click();
    await adminPage.locator(`[data-rename-view-tab-icon="${tabId}"]`).selectOption("star");
    await adminPage.locator(`[data-rename-view-tab-form="${tabId}"] button[type="submit"]`).click();
    await expect(
      adminPage.locator(`[data-custom-view-tab="${tabId}"] [data-view-tab-icon="star"]`),
    ).toBeVisible();

    // Board subGroupBy & showEmptyGroups
    await adminPage.locator('[data-builtin-view-tab="board"]').click();
    await adminPage.locator("[data-board-toolbar]").waitFor();
    await adminPage.locator("[data-board-subgroup-by]").selectOption("assignee");
    await expect(adminPage.locator("[data-board-subgroup]").first()).toBeVisible();
    await adminPage.locator("[data-board-show-empty-groups]").uncheck();

    // Viewer stays strictly read-only across List, View Tabs, and Task Pane
    const child = await createTask(server, adminJar, projectId, {
      title: "Read-only child", parentTaskId: adminTaskId,
    });
    await viewerPage.reload();
    await viewerPage.locator("[data-list-toolbar]").waitFor();
    await expect(viewerPage.locator(`[data-task-row="${child.id}"]`)).toBeVisible();
    await expect(viewerPage.locator("[data-subtask-footer], [data-inline-add-subtask]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-inline-edit-start]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-view-tab-actions]")).toHaveCount(0);
    await viewerPage.locator(`[data-task-row="${adminTaskId}"] [data-list-open-task]`).click();
    await viewerPage.locator("aside[data-task-pane]").waitFor();
    await expect(viewerPage.locator("[data-mention-popover]")).toHaveCount(0);
  });
});
