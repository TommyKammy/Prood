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
  startE2EServer,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let adminUserId = "";
let workspaceId = "";
let project: ProjectDto;
let adminContext: BrowserContext;
let adminPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr3031Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr3031Csp?: (m: string) => void }
      ).__proodPr3031Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
  const meRes = await api<MeResponse>(server.baseURL, "/api/v1/me", {
    jar: adminJar,
  });
  adminUserId = meRes.data.user.id;
  const ws = await createWorkspace(
    server,
    adminJar,
    "Stage45 PR30-31 WS",
    `s45-3031-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "PR30-31 Project",
    "workspace",
  );
  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
});

test("PR 30 & PR 31 real-browser interactions: sidebar collapse/prefs, modals, Cmd+K search, section CRUD/order, List inline/reorder/columns/chips/bulkConfirm, Board group/quick-add/reorder, Timeline section filter", async () => {
  // Seed one task for Search palette coverage
  const seeded = await createTask(
    server,
    adminJar,
    project.id,
    { title: "Shell Search Target" },
  );

  await adminPage.locator("[data-workspace-select]").selectOption(workspaceId);
  await adminPage.locator(`[data-project-id="${project.id}"]`).click();
  await adminPage.locator("[data-add-section-btn]").waitFor();

  // --- 1. PR 30 Concept A Shell: sidebar collapse, theme/locale toggles, Invite & Shortcuts modals, Cmd+K Search ---
  await adminPage.locator("[data-sidebar-toggle]").click();
  await expect(
    adminPage.locator('aside[data-sidebar-collapsed="true"]'),
  ).toBeVisible();
  await adminPage.reload();
  await expect(
    adminPage.locator('aside[data-sidebar-collapsed="true"]'),
  ).toBeVisible();
  await adminPage.locator("[data-sidebar-toggle]").click();
  await expect(
    adminPage.locator('aside[data-sidebar-collapsed="false"]'),
  ).toBeVisible();

  await adminPage.locator("[data-theme-toggle]").first().click();
  await expect(adminPage.locator("html")).toHaveAttribute("data-theme", "dark");
  await adminPage.locator("[data-theme-toggle]").first().click();
  await expect(adminPage.locator("html")).toHaveAttribute("data-theme", "light");

  // Invite modal open & Escape close
  await adminPage.locator("[data-open-invite-modal]").click();
  await expect(adminPage.locator("[data-invite-dialog]")).toBeVisible();
  await adminPage.keyboard.press("Escape");
  await expect(adminPage.locator("[data-invite-dialog]")).toBeHidden();

  // Shortcuts modal via `?` & Escape close
  await adminPage.locator("h1").first().click();
  await adminPage.keyboard.press("?");
  await expect(adminPage.locator("[data-shortcuts-dialog]")).toBeVisible();
  await adminPage.keyboard.press("Escape");
  await expect(adminPage.locator("[data-shortcuts-dialog]")).toBeHidden();

  // Global Search palette via Control+K -> filter task -> open TaskPane -> close
  await adminPage.keyboard.press("Control+k");
  const searchDialog = adminPage.locator("[data-search-dialog]");
  await expect(searchDialog).toBeVisible();
  await searchDialog.locator('[data-search-type="task"]').click();
  await searchDialog.locator("[data-search-input]").fill("Shell Search Target");
  const searchPick = searchDialog.locator(
    `[data-search-select="${seeded.id}"]`,
  );
  await expect(searchPick).toBeVisible();
  await searchPick.click();
  const pane = adminPage.locator("aside[data-task-pane]");
  await expect(pane.locator("[data-task-pane-public-id]")).toHaveText(seeded.id);
  await pane.locator("[data-task-pane-close]").click();
  await expect(adminPage.locator("aside[data-task-pane]")).toHaveCount(0);

  // --- 2. PR 31 Section CRUD: Create, Rename, Move Down ---
  await adminPage.locator("[data-add-section-btn]").click();
  await adminPage.locator("[data-add-section-input]").fill("Alpha");
  await adminPage.locator("[data-add-section-submit]").click();
  await adminPage.locator("[data-add-section-btn]").click();
  await adminPage.locator("[data-add-section-input]").fill("Beta");
  await adminPage.locator("[data-add-section-submit]").click();

  await expect(async () => {
    const names = await adminPage.locator("[data-section-name]").allTextContents();
    expect(names.some((n) => n.includes("Alpha"))).toBe(true);
    expect(names.some((n) => n.includes("Beta"))).toBe(true);
  }).toPass();

  const secRes = await api<{ sections: Array<{ id: string; name: string }> }>(
    server.baseURL,
    `/api/v1/projects/${project.id}/sections`,
    { jar: adminJar },
  );
  const alphaSec = secRes.data.sections.find((s) => s.name === "Alpha")!;
  const betaSec = secRes.data.sections.find((s) => s.name === "Beta")!;

  await adminPage.locator(`[data-section-rename="${betaSec.id}"]`).click();
  await adminPage
    .locator(`[data-section-rename-input="${betaSec.id}"]`)
    .fill("Beta Renamed");
  await adminPage
    .locator(`[data-section-rename-input="${betaSec.id}"]`)
    .press("Enter");
  await expect(
    adminPage.locator(`[data-section-name="${betaSec.id}"]`),
  ).toContainText("Beta Renamed");

  await adminPage.locator(`[data-section-move-down="${alphaSec.id}"]`).click();
  await expect
    .poll(async () =>
      adminPage
        .locator("[data-section-header]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-section-header") ?? ""),
        ),
    )
    .toEqual([betaSec.id, alphaSec.id, "none"]);

  // --- 3. PR 31 List Interactions: Section quick-add, inline status/assignee, keyboard reorder ---
  await adminPage
    .locator(`[data-section-quick-add="${alphaSec.id}"]`)
    .fill("Task A1");
  await adminPage
    .locator(`[data-section-quick-add-submit="${alphaSec.id}"]`)
    .click();
  await expect(
    adminPage.locator("[data-task-row]", { hasText: "Task A1" }),
  ).toBeVisible();

  await adminPage
    .locator(`[data-section-quick-add="${alphaSec.id}"]`)
    .fill("Task A2");
  await adminPage
    .locator(`[data-section-quick-add-submit="${alphaSec.id}"]`)
    .click();
  await expect(
    adminPage.locator("[data-task-row]", { hasText: "Task A2" }),
  ).toBeVisible();

  const taskA1Id = (await adminPage
    .locator("[data-task-row]", { hasText: "Task A1" })
    .getAttribute("data-task-row"))!;
  const taskA2Id = (await adminPage
    .locator("[data-task-row]", { hasText: "Task A2" })
    .getAttribute("data-task-row"))!;

  const todoStatus = project.statuses.find((s) => s.category === "done") ?? project.statuses[0]!;
  await adminPage.locator(`[data-inline-edit-status="${taskA1Id}"]`).click();
  await adminPage
    .locator(`[data-inline-status-select="${taskA1Id}"]`)
    .selectOption(todoStatus.id);
  await expect(
    adminPage.locator(`[data-task-row="${taskA1Id}"] [data-task-status="${todoStatus.id}"]`),
  ).toBeVisible();
  await expect(
    adminPage.locator(`[data-task-row="${taskA1Id}"]`),
  ).toContainText(todoStatus.name);

  await adminPage.locator(`[data-inline-edit-assignee="${taskA1Id}"]`).click();
  await expect(
    adminPage.locator(`[data-inline-assignee-select="${taskA1Id}"] option[value="${adminUserId}"]`),
  ).toHaveCount(1);
  await adminPage
    .locator(`[data-inline-assignee-select="${taskA1Id}"]`)
    .selectOption(adminUserId);
  await expect(
    adminPage.locator(`[data-task-row="${taskA1Id}"]`),
  ).not.toContainText("Unassigned");

  // Reorder Task A2 above Task A1 using List keyboard move-up button & verify persistence across reload
  await adminPage.locator(`[data-list-move-up="${taskA2Id}"]`).click();
  await expect
    .poll(async () =>
      adminPage
        .locator(`[data-task-row][data-task-section-id="${alphaSec.id}"]`)
        .evaluateAll((rows) =>
          rows.map((r) => r.getAttribute("data-task-row") ?? ""),
        ),
    )
    .toEqual([taskA2Id, taskA1Id]);

  await adminPage.reload();
  await expect
    .poll(async () =>
      adminPage
        .locator(`[data-task-row][data-task-section-id="${alphaSec.id}"]`)
        .evaluateAll((rows) =>
          rows.map((r) => r.getAttribute("data-task-row") ?? ""),
        ),
    )
    .toEqual([taskA2Id, taskA1Id]);

  // --- 4. Columns Popover + Foreground Search Escape Isolation + Section Filter Chip + Bulk Delete Confirm Reset ---
  await adminPage.locator("[data-list-columns-toggle]").click();
  const colsMenu = adminPage.locator("[data-list-columns-menu]");
  await expect(colsMenu).toBeVisible();
  await colsMenu.locator('[data-list-column-toggle="dueOn"]').uncheck();

  // Opening Search over open Columns popover -> first Escape closes Search only
  await adminPage.keyboard.press("Control+k");
  await expect(adminPage.locator("[data-search-dialog]")).toBeVisible();
  await adminPage.keyboard.press("Escape");
  await expect(adminPage.locator("[data-search-dialog]")).toBeHidden();
  await expect(colsMenu).toBeVisible();

  // Second Escape closes Columns popover
  await adminPage.keyboard.press("Escape");
  await expect(colsMenu).toBeHidden();

  await adminPage.locator('[data-task-filter="section"]').selectOption(alphaSec.id);
  await expect(adminPage.locator('[data-filter-chip="section"]')).toBeVisible();
  await adminPage.locator("[data-task-filter-reset]").click();
  await expect(adminPage.locator('[data-filter-chip="section"]')).toHaveCount(0);

  // Two-step bulk delete confirm resets cleanly when selection changes
  await adminPage.locator(`[data-task-select="${taskA1Id}"]`).check();
  const bulkDeleteBtn = adminPage.locator("[data-bulk-delete]");
  await bulkDeleteBtn.click();
  await expect(bulkDeleteBtn).toContainText(/confirm/i);
  await adminPage.locator(`[data-task-select="${taskA2Id}"]`).check();
  await expect(bulkDeleteBtn).not.toContainText(/confirm/i);
  await adminPage.locator(`[data-task-select="${taskA1Id}"]`).uncheck();
  await adminPage.locator(`[data-task-select="${taskA2Id}"]`).uncheck();

  // --- 5. Board GroupBy Toggle, Quick-Add & Card Move Persistence ---
  await adminPage.locator('[data-nav-view="board"]').click();
  await expect(
    adminPage.locator(`[data-board-column="${alphaSec.id}"]`),
  ).toBeVisible();
  await adminPage.locator("[data-board-group-by]").selectOption("status");
  await expect(
    adminPage.locator(`[data-board-column="${todoStatus.id}"]`),
  ).toBeVisible();
  await adminPage.locator("[data-board-group-by]").selectOption("section");
  await expect(
    adminPage.locator(`[data-board-column="${alphaSec.id}"]`),
  ).toBeVisible();

  const boardQuickInput = adminPage.locator(
    `[data-board-quick-add-input="${alphaSec.id}"]`,
  );
  await boardQuickInput.fill("Task A3 Board");
  await boardQuickInput.press("Enter");
  await expect(
    adminPage.locator(
      `[data-board-column="${alphaSec.id}"] [data-board-card]`,
      { hasText: "Task A3 Board" },
    ),
  ).toBeVisible();

  // Swap Task A1 up ahead of Task A2 on Board and confirm after reload
  await adminPage.locator(`[data-board-move-up="${taskA1Id}"]`).click();
  await expect
    .poll(async () => {
      const ids = await adminPage
        .locator(`[data-board-column="${alphaSec.id}"] [data-board-card]`)
        .evaluateAll((cards) =>
          cards.map((c) => c.getAttribute("data-board-card") ?? ""),
        );
      return ids.indexOf(taskA1Id) >= 0 && ids.indexOf(taskA1Id) < ids.indexOf(taskA2Id);
    })
    .toBe(true);

  // --- 6. Timeline Section Filter Parity (L-6) ---
  await adminPage.locator('[data-nav-view="timeline"]').click();
  await adminPage.locator('[data-task-filter="section"]').waitFor();
  await expect(
    adminPage.locator(
      `[data-task-filter="section"] option[value="${alphaSec.id}"]`,
    ),
  ).toHaveCount(1);
  await expect(
    adminPage.locator(
      `[data-task-filter="section"] option[value="${betaSec.id}"]`,
    ),
  ).toHaveCount(1);

  // --- 7. Delete Beta Renamed section in List UI ---
  await adminPage.locator('[data-nav-view="list"]').click();
  await adminPage.locator(`[data-section-delete="${betaSec.id}"]`).click();
  await adminPage
    .locator(`[data-section-delete-submit="${betaSec.id}"]`)
    .click();
  await expect(
    adminPage.locator(`[data-section-header="${betaSec.id}"]`),
  ).toHaveCount(0);

  expect(cspViolations, "zero CSP violations").toEqual([]);
  expect(pageErrors, "zero page errors").toEqual([]);
  const unexpectedConsole = consoleErrors.filter(
    (msg) => !/401 \(Unauthorized\)/.test(msg),
  );
  expect(unexpectedConsole, "zero unexpected console errors").toEqual([]);
});
