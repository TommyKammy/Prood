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
  getTask,
  startE2EServer,
  toggleSidebarTheme,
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

  await toggleSidebarTheme(adminPage);
  await expect(adminPage.locator("html")).toHaveAttribute("data-theme", "dark");
  await toggleSidebarTheme(adminPage);
  await expect(adminPage.locator("html")).toHaveAttribute("data-theme", "light");

  // Invite modal open & Escape close
  await adminPage.locator("[data-sidebar-account-toggle]").click();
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

  await adminPage.locator(`[data-section-actions="${betaSec.id}"]`).click();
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

  await adminPage.locator(`[data-section-actions="${alphaSec.id}"]`).click();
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
  await expect(adminPage.locator("[data-section-quick-add]")).toHaveCount(0);
  await adminPage.locator(`[data-section-quick-open="${alphaSec.id}"]`).click();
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

  const title = adminPage.locator(`[data-inline-edit-title="${taskA1Id}"]`);
  await title.dblclick();
  const titleInput = adminPage.locator(`[data-inline-title-input="${taskA1Id}"]`);
  await expect(titleInput).toBeFocused();
  const caret = await titleInput.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd]);
  expect(caret[0]).toBe(caret[1]);
  expect(caret[0]).toBeGreaterThan(0);
  expect(caret[0]).toBeLessThan("Task A1".length);
  await titleInput.press("Escape");
  await title.press("F2");
  expect(await titleInput.evaluate((input: HTMLInputElement) =>
    input.value.substring(input.selectionStart ?? 0, input.selectionEnd ?? 0),
  )).toBe("Task A1");
  await titleInput.fill("Draft to discard");
  await titleInput.press("Escape");
  await expect(title).toBeFocused();
  await expect(title).toHaveText("Task A1");
  const due = adminPage.locator(`[data-inline-edit-due="${taskA1Id}"]`);
  await due.click();
  const dueInput = adminPage.locator(`[data-inline-due-input="${taskA1Id}"]`);
  await expect(dueInput).toBeFocused();
  await dueInput.press("Escape");
  await expect(due).toBeFocused();

  const grip = adminPage.locator(`[data-list-grip="${taskA1Id}"]`);
  const targetRow = adminPage.locator(`[data-task-row="${taskA2Id}"]`);
  await grip.hover();
  const gripRect = (await grip.boundingBox())!;
  const targetRect = (await targetRow.boundingBox())!;
  await adminPage.mouse.move(gripRect.x + gripRect.width / 2, gripRect.y + gripRect.height / 2);
  await adminPage.mouse.down();
  const x = targetRect.x + 16;
  await adminPage.mouse.move(x, targetRect.y + 5, { steps: 10 });
  await adminPage.mouse.move(x + 1, targetRect.y + 5);
  await expect(targetRow).toHaveAttribute("data-drop-edge", "before");
  await adminPage.mouse.move(x, targetRect.y + targetRect.height - 4);
  await expect(targetRow).toHaveAttribute("data-drop-edge", "after");
  const reorderUrl = `**/tasks/${taskA1Id}/reorder`;
  const firstDrop = adminPage.waitForResponse(reorderUrl);
  await adminPage.mouse.up();
  const alphaRows = adminPage.locator(`[data-task-row][data-task-section-id="${alphaSec.id}"]`);
  await expect(alphaRows.first()).toHaveAttribute("data-task-row", taskA2Id);
  await expect(adminPage.locator("[data-drop-edge]")).toHaveCount(0);
  expect((await firstDrop).ok()).toBe(true);
  await adminPage.reload();
  await expect(alphaRows.first()).toHaveAttribute("data-task-row", taskA2Id);
  await adminPage.locator(`[data-list-row-actions="${taskA1Id}"]`).click();
  const moveUp = adminPage.waitForResponse(reorderUrl);
  await adminPage.locator(`[data-list-move-up="${taskA1Id}"]`).click();
  await expect(alphaRows.first()).toHaveAttribute("data-task-row", taskA1Id);
  expect((await moveUp).ok()).toBe(true);

  // Finish the first save while the return drag is over Alpha. Both the
  // native drag target and the confirmed version must survive the refresh.
  const betaHeader = adminPage.locator(`[data-section-header="${betaSec.id}"]`);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await adminPage.route(reorderUrl, async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  const dragOver = async (target: typeof grip, edge: "before" | "after") => {
    await grip.hover();
    await adminPage.mouse.down();
    const rect = (await target.boundingBox())!;
    const y = rect.y + (edge === "before" ? 4 : rect.height / 2);
    await adminPage.mouse.move(rect.x + 15, y, { steps: 8 });
    await adminPage.mouse.move(rect.x + 16, y);
    await expect(target).toHaveAttribute("data-drop-edge", edge);
  };
  try {
    await dragOver(betaHeader, "after");
    await adminPage.mouse.up();
    await expect(adminPage.locator(`[data-task-row="${taskA1Id}"]`)).toHaveAttribute("data-task-section-id", betaSec.id);
    await dragOver(targetRow, "before");
    const firstSave = adminPage.waitForResponse(reorderUrl);
    const refresh = adminPage.waitForResponse(r =>
      r.request().method() === "GET" && r.url().includes(`/projects/${project.id}/tasks`));
    release();
    const saved = (await (await firstSave).json()).task;
    await (await refresh).finished();
    await expect(targetRow).toHaveAttribute("data-drop-edge", "before");
    const secondSave = adminPage.waitForResponse(reorderUrl);
    await adminPage.mouse.up();
    await expect(alphaRows.first()).toHaveAttribute("data-task-row", taskA1Id);
    const result = await secondSave;
    expect(result.request().postDataJSON().expectedUpdatedAt).toBe(saved.updatedAt);
    expect(result.status()).toBe(200);
  } finally {
    release();
  }
  await adminPage.reload();
  await expect(alphaRows.first()).toHaveAttribute("data-task-row", taskA1Id);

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
  // Hold the assignee write until another row's menu is open. The refresh
  // must rebuild that menu against the new snapshot without losing focus.
  let releaseAssignment!: () => void;
  const assignment = new Promise<void>(resolve => { releaseAssignment = resolve; });
  await adminPage.route(`**/tasks/${taskA1Id}`, async route => {
    await assignment;
    await route.continue();
  }, { times: 1 });
  const moveA2 = adminPage.locator(`[data-list-move-up="${taskA2Id}"]`);
  try {
    await adminPage.locator(`[data-inline-assignee-select="${taskA1Id}"]`).selectOption(adminUserId);
    await adminPage.locator(`[data-list-row-actions="${taskA2Id}"]`).click();
    await expect(moveA2).toBeVisible();
    await moveA2.focus();
  } finally {
    releaseAssignment();
  }
  await expect(adminPage.locator(`[data-task-row="${taskA1Id}"] [data-task-assignee]`))
    .toHaveAttribute("data-task-assignee", adminUserId);
  await expect(moveA2).toBeFocused();

  // Reorder A2 above A1 and wait for the write before reloading.
  const savedOrder = adminPage.waitForResponse(`**/tasks/${taskA2Id}/reorder`);
  await moveA2.click();
  await expect
    .poll(async () =>
      adminPage
        .locator(`[data-task-row][data-task-section-id="${alphaSec.id}"]`)
        .evaluateAll((rows) =>
          rows.map((r) => r.getAttribute("data-task-row") ?? ""),
        ),
    )
    .toEqual([taskA2Id, taskA1Id]);
  expect((await savedOrder).ok()).toBe(true);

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

  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.click("[data-filter-add]");
  await adminPage.click('[data-filter-choice="section"]');
  await adminPage.locator('[data-task-filter="section"]').selectOption(alphaSec.id);
  await adminPage.click("[data-list-apply]");
  await adminPage.click('[data-list-tool="filter"]');
  await expect(adminPage.locator('[data-filter-chip="section"]')).toBeVisible();
  await adminPage.locator("[data-task-filter-reset]").click();
  await expect(adminPage.locator('[data-filter-chip="section"]')).toHaveCount(0);

  // Two-step bulk delete confirm resets cleanly when selection changes
  await adminPage.locator(`[data-list-grip="${taskA1Id}"]`).click();
  const bulkDeleteBtn = adminPage.locator("[data-bulk-delete]");
  await adminPage.locator("[data-bulk-more]").click();
  await bulkDeleteBtn.click();
  await expect(bulkDeleteBtn).toContainText(/confirm/i);
  await adminPage.locator(`[data-list-grip="${taskA2Id}"]`).click();
  await expect(bulkDeleteBtn).not.toContainText(/confirm/i);
  await adminPage.locator(`[data-list-grip="${taskA1Id}"]`).click();
  await adminPage.locator(`[data-list-grip="${taskA2Id}"]`).click();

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
  await adminPage.locator(`[data-board-card-menu="${taskA1Id}"]`).click();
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
  await adminPage.locator('[data-timeline-tool="filter"]').click();
  await adminPage.locator("[data-filter-add]").click();
  await adminPage.locator('[data-filter-choice="section"]').click();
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
  await adminPage.locator(`[data-section-actions="${betaSec.id}"]`).click();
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

test("List navigates rows, inserts siblings and children, reorders sections and steps through visible details", async () => {
  const page = adminPage;
  const target = await createProject(server, adminJar, workspaceId, "List navigation", "workspace");
  async function section(name: string) {
    const response = await api<{ section: { id: string } }>(server.baseURL,
      `/api/v1/projects/${target.id}/sections`, { method: "POST", jar: adminJar, json: { name } });
    return response.data.section.id;
  }
  const plan = await section("Plan");
  const build = await section("Build");
  const first = await createTask(server, adminJar, target.id, { title: "A", sectionId: plan });
  const last = await createTask(server, adminJar, target.id, { title: "D", sectionId: plan });
  await createTask(server, adminJar, target.id, { title: "E", sectionId: build });
  await page.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${target.id}&view=list`);
  const titles = page.locator("[data-task-row] [data-inline-edit-title]");
  const row = (id: string) => page.locator(`[data-task-row="${id}"]`);
  const insertion = page.locator("[data-list-insertion]");
  const step = (direction: number) => page.locator(`[data-task-pane-step="${direction}"]`);
  const paneTitle = page.locator("[data-task-pane-title]");
  await expect(titles).toHaveText(["A", "D", "E"]);
  await row(first.id).focus();
  await page.keyboard.down("Tab");
  await page.keyboard.press("n");
  await page.keyboard.up("Tab");
  await expect(page.locator("[data-add-section-input]")).toBeFocused();
  await page.keyboard.press("Escape");
  await page.locator(`[data-section-name="${plan}"]`).click();
  const rename = page.locator(`[data-section-rename-input="${plan}"]`);
  await rename.fill("Planning");
  await row(first.id).focus();
  await expect(page.locator(`[data-section-name="${plan}"]`)).toHaveText("Planning");
  await row(first.id).press("ArrowDown");
  await expect(row(last.id)).toBeFocused();
  await page.keyboard.press("Shift+ArrowUp");
  await expect(page.locator("[data-task-row].is-selected")).toHaveCount(2);
  await expect(page.locator("[data-task-row].is-selected .prood-list-leading-cell").first())
    .toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(page.locator("[data-task-row].is-selected")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("k");
  await expect(row(first.id)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(titles.first()).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(insertion).toBeFocused();
  await insertion.fill("B");
  await insertion.press("Enter");
  await expect(titles).toHaveText(["A", "B", "D", "E"]);
  await expect(insertion).toBeFocused();
  await insertion.press("Escape");
  await row(last.id).press("Shift+Enter");
  await insertion.fill("C");
  await insertion.press("Enter");
  await expect(titles).toHaveText(["A", "B", "C", "D", "E"]);
  await insertion.press("Escape");
  await row(first.id).focus();
  await page.keyboard.down("Tab");
  await page.keyboard.press("s");
  await page.keyboard.up("Tab");
  await expect(insertion).toBeFocused();
  for (const title of ["A1", "A2"]) {
    await insertion.fill(title);
    await insertion.press("Enter");
  }
  await expect(titles).toHaveText(["A", "A1", "A2", "B", "C", "D", "E"]);
  await insertion.press("Escape");
  await expect(row(first.id).locator("[data-subtask-count]")).toHaveAttribute("data-count", "2");
  await row(first.id).locator("[data-subtask-toggle]").click();
  await expect(titles).toHaveText(["A", "B", "C", "D", "E"]);
  await row(first.id).focus();
  await page.keyboard.down("Tab");
  await page.keyboard.press("Enter");
  await page.keyboard.up("Tab");
  await expect(paneTitle).toHaveValue("A");
  await expect(step(-1)).toBeDisabled();
  await step(1).click();
  await expect(paneTitle).toHaveValue("B");
  await paneTitle.fill("");
  await expect(page.locator("[data-task-pane-save]")).toBeVisible();
  await step(1).click();
  await expect(paneTitle).toHaveValue("");
  await page.locator("[data-task-pane-leave-continue]").click();
  await page.locator("[data-task-pane-discard]").click();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-task-row]").nth(1)).toBeFocused();
  await page.locator(`[data-section-collapse="${plan}"]`).click();
  await page.locator(`[data-section-add-task="${plan}"]`).click();
  await expect(insertion).toBeFocused();
  await insertion.fill("Start");
  await insertion.press("Enter");
  await expect(titles.first()).toHaveText("Start");
  await insertion.press("Escape");
  const saved = page.waitForResponse(response => response.url().endsWith(`/sections/${build}/reorder`));
  await page.locator(`[data-section-grip="${build}"]`).dragTo(page.locator(`[data-section-header="${plan}"]`),
    { targetPosition: { x: 100, y: 4 } });
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(titles).toHaveText(["E", "Start", "A", "A1", "A2", "B", "C", "D"]);
  await page.locator("[data-task-row]").nth(3).locator("[data-list-open-task]").click();
  await expect(paneTitle).toHaveValue("A1");
  await page.locator(`[data-task-pane-parent-crumb="${first.id}"]`).click();
  await expect(paneTitle).toHaveValue("A");
  await page.locator("[data-pane-group=related] > summary").click();
  await expect(page.locator("[data-task-pane-subtask]")).toHaveText(["A1", "A2"]);
  await page.locator("[data-task-pane-close]").click();
});

test("List keeps one composer, restores drafts and reveals the child visited in the details pane", async () => {
  const page = adminPage;
  const target = await createProject(server, adminJar, workspaceId, "Section controls", "workspace");
  const response = await api<{ section: { id: string } }>(server.baseURL,
    `/api/v1/projects/${target.id}/sections`, { method: "POST", jar: adminJar, json: { name: "Inbox" } });
  const section = response.data.section.id;
  await page.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${target.id}&view=list`);
  const header = page.locator(`[data-section-header="${section}"]`);
  const footer = page.locator(`[data-section-quick-open="${section}"]`);
  const input = page.locator(`[data-section-quick-add="${section}"]`);
  const actions = header.locator("[data-section-actions]");
  const add = header.locator("[data-section-add-task]");
  const menu = header.locator("[data-section-menu]");
  await expect(footer).toBeVisible();
  await expect(input).toHaveCount(0);
  await expect(menu).toBeHidden();
  await header.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  const rerender = () => page.locator("[data-sidebar-toggle]").evaluate(el => (el as HTMLElement).click());
  // A pending project snapshot can replace the list during a press or while navigating the menu.
  await actions.hover();
  await page.mouse.down();
  await rerender();
  await page.mouse.up();
  await expect(page.locator(".prood-workspace-layout")).toHaveAttribute("data-sidebar-collapsed", "true");
  await expect(menu).toBeVisible();
  await actions.click();
  await expect(menu).toBeHidden();
  await actions.click();
  const remove = menu.locator("[data-section-delete]");
  await expect(menu.locator("[data-section-rename]")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(remove).toBeFocused();
  await rerender();
  await expect(page.locator(".prood-workspace-layout")).toHaveAttribute("data-sidebar-collapsed", "false");
  await expect(menu).toBeVisible();
  await expect(remove).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(actions).toBeFocused();
  await add.click();
  await expect(input).toBeFocused();
  await expect(footer).toBeHidden();
  await input.fill("Parent");
  await input.press("Enter");
  const parent = page.locator("[data-task-row]").filter({ hasText: "Parent" });
  await expect(parent).toBeVisible();
  await input.fill("Keep this draft");
  await parent.locator("[data-inline-add-subtask]").click();
  const childInput = page.locator("[data-inline-subtask-input]");
  await expect(childInput).toBeFocused();
  await expect(page.locator(".prood-inline-quick-add-row")).toHaveCount(1);
  await childInput.fill("Child");
  await childInput.press("Enter");
  const child = page.locator("[data-task-row]").filter({ hasText: "Child" });
  await expect(child).toBeVisible();
  await childInput.press("Escape");
  await expect(parent).toBeFocused();
  await parent.locator("[data-subtask-count]").click();
  await expect(child).toHaveCount(0);
  await parent.locator("[data-subtask-toggle]").click();
  await expect(child).toBeVisible();
  await parent.locator("[data-subtask-toggle]").click();
  await parent.locator("[data-list-grip]").click();
  await footer.click();
  await expect(input).toHaveValue("Keep this draft");
  await parent.locator("[data-list-open-task]").click();
  await page.locator("[data-pane-group=related] > summary").click();
  await page.locator("[data-task-pane-subtask]").click();
  const pane = page.locator("[data-task-pane-title]");
  await expect(pane).toHaveValue("Child");
  await expect(child).toBeVisible();
  await page.locator("[data-task-pane-parent-crumb]").click();
  await expect(pane).toHaveValue("Parent");
  const related = page.locator("[data-pane-group=related]");
  if (await related.getAttribute("open") === null) await related.locator(":scope > summary").click();
  await page.locator("[data-task-pane-subtask]").click();
  await expect(pane).toHaveValue("Child");
  await page.locator("[data-task-pane-close]").click();
  await expect(child).toBeFocused();
  await expect(parent).toHaveClass(/is-selected/);
  await expect(input).toHaveValue("Keep this draft");
  await input.press("Escape");
  await expect(footer).toBeFocused();
  await expect(input).toHaveCount(0);
  await page.reload();
  await expect(header).toBeVisible();
  await expect(child).toHaveAttribute("data-task-depth", "1");
  await expect(parent.locator("[data-subtask-count]")).toHaveAttribute("data-count", "1");
  await add.click();
  await expect(page.locator("[data-list-insertion]")).toBeFocused();
  await footer.click();
  await expect(input).toBeFocused();
  await parent.locator("[data-inline-add-subtask]").click();
  await expect(page.locator('[data-task-depth="0"] + tr [data-inline-subtask-input]')).toBeFocused();
  await childInput.fill("First item");
  await childInput.press("Enter");
  const children = page.locator('[data-task-depth="1"] [data-inline-edit-title]');
  await expect(children).toHaveText(["First item", "Child"]);
  await page.reload();
  await expect(children).toHaveText(["First item", "Child"]);
});

test("List comparison accepts an existing row drop and can promote an inherited child", async () => {
  const page = adminPage;
  const target = await createProject(server, adminJar, workspaceId, "Pane drop", "workspace");
  const parent = await createTask(server, adminJar, target.id, { title: "Launch" });
  const child = await createTask(server, adminJar, target.id, { title: "Inherited", parentTaskId: parent.id });
  const source = await createTask(server, adminJar, target.id, { title: "Review" });
  await page.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${target.id}&view=list`);
  const row = (id: string) => page.locator(`[data-task-row="${id}"]`);
  await row(parent.id).locator("[data-list-open-task]").click();
  await page.locator("[data-task-pane-more]").click();
  await page.locator("[data-task-pane-more-compare]").click();
  await expect(page.locator("[data-task-pane]")).toHaveClass(/is-comparing/);
  await expect(page.locator("[data-task-pane-backdrop]")).toBeHidden();
  const zone = page.locator(`[data-subtask-drop="${parent.id}"]`);
  await expect(zone).toBeAttached();
  await row(source.id).locator("[data-list-grip]").dragTo(zone);
  const related = page.locator("[data-pane-group=related]");
  if (await related.getAttribute("open") === null) await related.locator("summary").first().click();
  await expect(zone.locator("[data-task-pane-subtask]")).toHaveText(["Inherited", "Review"]);
  await page.locator("[data-task-pane-close]").click();
  await row(child.id).click({ button: "right" });
  await page.locator("[data-list-promote]").click();
  await expect(row(child.id)).toHaveAttribute("data-task-depth", "0");
  await row(source.id).click({ button: "right" });
  await page.locator("[data-list-add-child]").click();
  const quick = page.locator("[data-list-insertion]");
  await quick.evaluate(input => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Review 1\nReview 2");
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  });
  await expect(page.locator('[data-task-depth="2"] [data-inline-edit-title]')).toHaveText(["Review 1", "Review 2"]);
  await page.reload();
  await expect(page.locator('[data-task-depth="2"] [data-inline-edit-title]')).toHaveText(["Review 1", "Review 2"]);
  await expect(row(child.id)).toHaveAttribute("data-task-depth", "0");
  await expect(row(source.id)).toHaveAttribute("data-task-depth", "1");
  await row(source.id).locator("[data-list-open-task]").click();
  await expect(page.locator("[data-task-pane-parent-crumb]")).toHaveAttribute("data-task-pane-parent-crumb", parent.id);
  await page.locator("[data-task-pane-close]").click();
});

test("List retries a committed section task after response loss and reload", async () => {
  const page = adminPage;
  const project = await createProject(server, adminJar, workspaceId, "Section retry", "workspace");
  const path = "/api/v1/projects/" + project.id;
  const section = await api<{ section: { id: string } }>(server.baseURL, path + "/sections",
    { method: "POST", jar: adminJar, json: { name: "Retry" } });
  const id = section.data.section.id;
  const attempts: string[] = [];
  await page.route("**" + path + "/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue();
    attempts.push(route.request().postDataJSON().idempotencyKey);
    const saved = await route.fetch();
    expect(saved.status()).toBe(attempts.length === 1 ? 201 : 200);
    if (attempts.length === 1) return route.abort("connectionreset");
    await route.fulfill({ response: saved });
  });
  await page.goto(server.baseURL + "/?workspace=" + workspaceId + "&project=" + project.id + "&view=list");
  const submit = async () => {
    await page.locator(`[data-section-quick-open="${id}"]`).click();
    const input = page.locator(`[data-section-quick-add="${id}"]`);
    await input.fill("Retry after reload");
    await input.press("Enter");
  };
  await submit();
  await expect(page.locator("[data-section-submission] button")).toBeVisible();
  await page.reload();
  await submit();
  await expect.poll(() => attempts.length).toBe(2);
  await expect(page.locator("[data-section-submission]")).toHaveCount(0);
  expect(attempts[0]).toBeTruthy();
  expect(attempts[1]).toBe(attempts[0]);
  await page.reload();
  await expect(page.locator("[data-inline-edit-title]")).toHaveText(["Retry after reload"]);
});

test("List commits on a neighboring cell click and accepts repeated titles before the first save finishes", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Continuous list editing", "workspace");
  const section = await api<{ section: { id: string } }>(server.baseURL,
    `/api/v1/projects/${target.id}/sections`, { method: "POST", jar: adminJar, json: { name: "Queue" } });
  const sectionId = section.data.section.id;
  const original = await createTask(server, adminJar, target.id, { title: "Before", sectionId });
  await adminPage.reload();
  await adminPage.locator("[data-workspace-select]").selectOption(workspaceId);
  await adminPage.locator(`[data-project-id="${target.id}"]`).click();
  const row = adminPage.locator(`[data-task-row="${original.id}"]`);
  const title = row.locator("[data-inline-edit-title]");
  await title.dblclick();
  await row.locator("[data-inline-title-input]").fill("変更済み");
  let releasePatch!: () => void;
  const patchGate = new Promise<void>((resolve) => { releasePatch = resolve; });
  const patchStarted = adminPage.waitForRequest((r) => r.method() === "PATCH" && r.url().endsWith(`/tasks/${original.id}`));
  await adminPage.route(`**/tasks/${original.id}`, async (route) => {
    if (route.request().method() === "PATCH") await patchGate;
    await route.continue();
  });
  try {
    await row.locator("[data-task-status]").click({ position: { x: 5, y: 5 } });
    await patchStarted;
    await expect(title).toHaveText("変更済み");
    await expect(row.locator("[data-inline-status-select]")).toBeFocused();
  } finally {
    releasePatch();
  }
  const quick = adminPage.locator(`[data-section-quick-add="${sectionId}"]`);
  const creates: string[] = [];
  let releaseCreates!: () => void;
  const createGate = new Promise<void>((resolve) => { releaseCreates = resolve; });
  const firstCreate = adminPage.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/projects/${target.id}/tasks`));
  await adminPage.route(`**/projects/${target.id}/tasks`, async (route) => {
    if (route.request().method() === "POST") {
      creates.push(route.request().postDataJSON().title);
      await createGate;
    }
    await route.continue();
  });
  const titles = ["設計する", "レビューする", "公開する", "公開する"];
  try {
    await adminPage.locator(`[data-section-quick-open="${sectionId}"]`).click();
    await expect(quick).toBeFocused();
    for (const text of titles) {
      await adminPage.keyboard.insertText(text);
      await adminPage.keyboard.press("Enter");
      await expect(quick).toBeFocused();
      await expect(quick).toHaveValue("");
    }
    await firstCreate;
    await expect(adminPage.locator("[data-section-submission] .prood-task-title")).toHaveText(titles);
    await adminPage.keyboard.insertText("次の下書き");
  } finally {
    releaseCreates();
  }
  const visibleTitles = adminPage.locator(`[data-task-section-id="${sectionId}"] [data-inline-edit-title]`);
  await expect(visibleTitles).toHaveText(["変更済み", ...titles]);
  await expect(adminPage.locator("[data-section-submission]")).toHaveCount(0);
  await expect(quick).toBeFocused();
  await expect(quick).toHaveValue("次の下書き");
  expect(creates).toEqual(titles);
  await adminPage.reload();
  await expect(visibleTitles).toHaveText(["変更済み", ...titles]);
});

test("List selects visible ranges and individually toggles rows, then reorders before persistence", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Row gestures", "workspace");
  for (const title of ["A", "B", "C", "D"]) {
    await createTask(server, adminJar, target.id, { title });
  }
  await adminPage.reload();
  await adminPage.locator("[data-workspace-select]").selectOption(workspaceId);
  await adminPage.locator(`[data-project-id="${target.id}"]`).click();
  const titles = adminPage.locator("[data-task-row] [data-inline-edit-title]");
  const selected = adminPage.locator("[data-task-row].is-selected [data-inline-edit-title]");
  const cell = (text: string) => adminPage.locator("[data-inline-edit-title]").filter({ hasText: new RegExp(`^${text}$`) });
  await expect(titles).toHaveText(["A", "B", "C", "D"]);
  await expect(adminPage.locator("table input[type=checkbox]")).toHaveCount(0);
  await expect(adminPage.locator("[data-create-task-form], [data-task-filter-bar], [data-task-public-id]")).toHaveCount(0);
  const top = async () => (await titles.first().boundingBox())!.y;
  const before = await top();
  await adminPage.click('[data-list-tool="filter"]');
  await expect(adminPage.locator("[data-task-filter-bar]")).toBeVisible();
  expect(await top()).toBe(before);
  await adminPage.keyboard.press("Escape");
  const rowB = adminPage.locator("[data-task-row]").filter({ has: cell("B") });
  await rowB.press("Control+a");
  await expect(selected).toHaveCount(4);
  await expect(rowB).toBeFocused();
  await adminPage.locator("[data-bulk-clear]").click();
  await expect(rowB).toBeFocused();
  await expect(selected).toHaveCount(0);
  await adminPage.keyboard.press("Shift+ArrowDown");
  await expect(selected).toHaveText(["B", "C"]);
  await adminPage.keyboard.press("Escape");
  await expect(adminPage.locator("[data-task-row]").filter({ has: cell("C") })).toBeFocused();
  await expect(selected).toHaveCount(0);

  await adminPage.locator("[data-list-grip]").nth(1).click();
  await adminPage.locator("[data-list-row-actions]").last().click();
  await adminPage.locator("[data-list-select-action]").click();
  await expect(selected).toHaveText(["B", "D"]);
  await adminPage.locator("[data-bulk-more]").click();
  await adminPage.locator("[data-bulk-select-all]").click();
  await expect(selected).toHaveCount(4);
  await adminPage.locator("[data-list-search-toggle]").click();
  const search = adminPage.locator("[data-list-search]");
  await expect(search).toBeFocused();
  await search.fill("b");
  await expect(adminPage.locator("[data-bulk-count]")).toHaveAttribute("data-bulk-count", "1");
  await expect(adminPage.locator("[data-task-row]:visible")).toHaveCount(1);
  await search.fill("missing");
  await expect(adminPage.locator("[data-bulk-bar]")).toHaveCount(0);
  await search.press("Escape");
  await expect(adminPage.locator("[data-list-search-toggle]")).toBeFocused();
  await expect(adminPage.locator("[data-task-row]:visible")).toHaveCount(4);
  // A filtered-out anchor must not reappear after clearing the search.
  await expect(selected).toHaveCount(0);
  await cell("B").click({ modifiers: ["Shift"] });
  await expect(selected).toHaveText(["B"]);
  await cell("D").click({ modifiers: ["Shift"] });
  await expect(selected).toHaveText(["B", "C", "D"]);
  await cell("C").click({ modifiers: ["Meta"] });
  await expect(selected).toHaveText(["B", "D"]);
  await cell("A").click({ modifiers: ["Control"] });
  await expect(selected).toHaveText(["A", "B", "D"]);
  await expect(adminPage.locator("[data-task-row].is-selected")).toHaveCount(3);
  await expect(adminPage.locator("[data-bulk-count]")).toHaveAttribute("data-bulk-count", "3");
  await expect(adminPage.locator("[data-inline-title-input], aside[data-task-pane]")).toHaveCount(0);

  async function dragBefore(source: string, destination: string) {
    const sourceRow = adminPage.locator("[data-task-row]").filter({ has: cell(source) });
    const destinationRow = adminPage.locator("[data-task-row]").filter({ has: cell(destination) });
    await sourceRow.locator("[data-list-grip]").dragTo(destinationRow, { targetPosition: { x: 10, y: 4 } });
  }
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const posted = adminPage.waitForRequest((r) => r.url().endsWith("/reorder"));
  await adminPage.route("**/tasks/*/reorder", async (route) => {
    await gate;
    await route.continue();
  }, { times: 1 });
  const persisted = adminPage.waitForResponse((res) => res.url().endsWith("/reorder") && res.ok());
  try {
    await dragBefore("D", "A");
    await posted;
    await expect(titles).toHaveText(["D", "A", "B", "C"]);
    await expect(selected).toHaveText(["D", "A", "B"]);
    // Rerender the list while the save is in flight, then range-select in its new order.
    await cell("C").click({ modifiers: ["Shift"] });
    await expect(selected).toHaveText(["A", "B", "C"]);
    await expect(titles).toHaveText(["D", "A", "B", "C"]);
  } finally {
    release();
  }
  await persisted;
  await adminPage.reload();
  await expect(titles).toHaveText(["D", "A", "B", "C"]);

  await adminPage.route("**/tasks/*/reorder", (route) => route.abort("failed"), { times: 1 });
  await dragBefore("C", "D");
  await expect(adminPage.locator("[data-list-mutation-error]")).toBeVisible();
  await expect(titles).toHaveText(["D", "A", "B", "C"]);
});

test("List searches collapsed branches in place and defers member lookup until the picker is used", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Search performance", "workspace");
  const section = await api<{ section: { id: string } }>(server.baseURL,
    `/api/v1/projects/${target.id}/sections`, { method: "POST", jar: adminJar, json: { name: "Later" } });
  const sectionId = section.data.section.id;
  const parent = await createTask(server, adminJar, target.id, { title: "Parent" });
  const child = await createTask(server, adminJar, target.id, { title: "Child", parentTaskId: parent.id });
  await createTask(server, adminJar, target.id, { title: "Find nested", parentTaskId: child.id });
  await createTask(server, adminJar, target.id, { title: "Find later", sectionId });
  const page = await adminContext.newPage();
  try {
    await trackPage(page);
    const requests: string[] = [];
    page.on("request", request => requests.push(new URL(request.url()).pathname));
    await page.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${target.id}&view=list`);
    const titles = page.locator("[data-task-row]:visible [data-inline-edit-title]");
    const toggle = page.locator("[data-list-search-toggle]");
    const parentToggle = page.locator(`[data-subtask-toggle="${parent.id}"]`);
    const sectionToggle = page.locator(`[data-section-collapse="${sectionId}"]`);
    await expect(titles).toHaveCount(4);
    await parentToggle.click();
    await sectionToggle.click();
    await expect(titles).toHaveText(["Parent"]);
    const original = await page.locator("[data-task-row]").elementHandle();
    const initial = requests.length;
    await page.locator("[data-list-grip]").click();
    await expect(page.locator("[data-bulk-bar]")).toBeVisible();
    for (let pass = 0; pass < 2; pass++) {
      await toggle.click();
      const search = page.locator("[data-list-search]");
      await expect(search).toBeFocused();
      await expect(titles).toHaveCount(4);
      await expect(parentToggle).toBeDisabled();
      await search.fill("Find");
      await expect(titles).toHaveCount(4);
      await search.fill("nested");
      await expect(titles).toHaveText(["Parent", "Child", "Find nested"]);
      await search.dispatchEvent("keydown", { key: "Escape", isComposing: true });
      await expect(search).toHaveValue("nested");
      if (pass) await toggle.click();
      else await search.press("Escape");
      await expect(toggle).toBeFocused();
      await expect(titles).toHaveText(["Parent"]);
      await expect(sectionToggle).toHaveAttribute("aria-expanded", "false");
      await expect(parentToggle).toHaveAttribute("aria-expanded", "false");
      expect(await original.evaluate(row => row.isConnected)).toBe(true);
    }
    expect(requests.slice(initial).filter(path => /\/(members|tasks)$/.test(path))).toEqual([]);
    const picker = page.locator("[data-bulk-assignee]");
    await picker.focus();
    await expect(picker.locator(`option[value="${adminUserId}"]`)).toHaveCount(1);
    expect(requests.filter(path => path.endsWith("/members"))).toHaveLength(1);
    await parentToggle.click();
    await expect(titles).toHaveCount(3);
    await expect(page.locator("[data-subtask-footer]")).toHaveCount(2);
    await parentToggle.click();
    await toggle.click();
    await page.locator("[data-list-search]").fill("nested");
    await page.locator(`[data-task-row="${child.id}"]`).hover();
    await page.locator(`[data-inline-add-subtask="${child.id}"]`).click();
    await expect(page.locator(`[data-list-insertion="${child.id}"]`)).toBeFocused();
  } finally {
    await page.close();
  }
});

test("List chains two drags of the same row while its first save is pending", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Queued reorders", "workspace");
  const a = await createTask(server, adminJar, target.id, { title: "A" });
  const b = await createTask(server, adminJar, target.id, { title: "B" });
  const c = await createTask(server, adminJar, target.id, { title: "C" });
  const titles = adminPage.locator("[data-task-row] [data-inline-edit-title]");
  await adminPage.goto(`/?workspace=${workspaceId}&project=${target.id}&view=list`);
  await expect(titles).toHaveText(["A", "B", "C"]);
  const url = `**/tasks/${c.id}/reorder`;
  const grip = adminPage.locator(`[data-task-row="${c.id}"] [data-list-grip]`);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await adminPage.route(url, async (route) => { await gate; await route.continue(); }, { times: 1 });
  const first = adminPage.waitForResponse(url);
  const second = adminPage.waitForResponse((res) =>
    res.url().endsWith(`/tasks/${c.id}/reorder`) && res.request().postDataJSON().afterTaskId === b.id,
  );
  try {
    for (const [id, order] of [[a.id, ["C", "A", "B"]], [b.id, ["A", "C", "B"]]] as const) {
      await grip.dragTo(adminPage.locator(`[data-task-row="${id}"]`), { targetPosition: { x: 10, y: 4 } });
      await expect(titles).toHaveText([...order]);
    }
  } finally {
    release();
  }
  const firstSave = await first;
  const saved = (await firstSave.json()).task;
  const secondSave = await second;
  expect(secondSave.request().postDataJSON().expectedUpdatedAt).toBe(saved.updatedAt);
  expect(secondSave.status()).toBe(200);
  await adminPage.reload();
  await expect(titles).toHaveText(["A", "C", "B"]);
});

test("List rejects a stale drag in a second tab and restores the saved order", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Two-tab reorder", "workspace");
  const a = await createTask(server, adminJar, target.id, { title: "A" });
  const b = await createTask(server, adminJar, target.id, { title: "B" });
  await createTask(server, adminJar, target.id, { title: "C" });
  const d = await createTask(server, adminJar, target.id, { title: "D" });
  const stale = await adminContext.newPage();
  const titles = (page: Page) => page.locator("[data-task-row] [data-inline-edit-title]");
  const dragBefore = (page: Page, id: string) =>
    page.locator(`[data-task-row="${d.id}"] [data-list-grip]`).dragTo(
      page.locator(`[data-task-row="${id}"]`), { targetPosition: { x: 10, y: 4 } },
    );
  const reorderUrl = `**/tasks/${d.id}/reorder`;
  const saved = ["A", "D", "B", "C"];
  try {
    // Only delay push notifications in tab two. Both drops and the recovery
    // fetch go to the live HTTP server and use the same database.
    await stale.route("**/workspaces/*/events*", (route) => route.fulfill({
      contentType: "text/event-stream", body: "retry: 60000\n: waiting\n\n",
    }));
    const url = `/?workspace=${workspaceId}&project=${target.id}&view=list`;
    await Promise.all([adminPage.goto(url), stale.goto(url)]);
    for (const page of [adminPage, stale]) await expect(titles(page)).toHaveText(["A", "B", "C", "D"]);

    const [first] = await Promise.all([adminPage.waitForResponse(reorderUrl), dragBefore(adminPage, b.id)]);
    expect(first.status()).toBe(200);
    expect(first.request().postDataJSON().expectedUpdatedAt).toBe(d.updatedAt);
    const winner = (await first.json()).task;
    expect(winner.updatedAt).not.toBe(d.updatedAt);
    await expect(titles(adminPage)).toHaveText(saved);
    await expect(titles(stale)).toHaveText(["A", "B", "C", "D"]);

    const [second] = await Promise.all([stale.waitForResponse(reorderUrl), dragBefore(stale, a.id)]);
    expect(second.request().postDataJSON().expectedUpdatedAt).toBe(d.updatedAt);
    expect(second.status()).toBe(409);
    expect((await second.json()).error.code).toBe("VERSION_CONFLICT");
    await expect(stale.locator("[data-list-mutation-error]")).toContainText(/Another tab|別のタブ/);
    await expect(titles(stale)).toHaveText(saved);
    const persisted = await stale.request.get(`/api/v1/tasks/${d.id}`);
    expect((await persisted.json()).task).toMatchObject({
      updatedAt: winner.updatedAt, sortOrder: winner.sortOrder,
    });
    await Promise.all([stale.reload(), adminPage.reload()]);
    for (const page of [adminPage, stale]) await expect(titles(page)).toHaveText(saved);
  } finally {
    await stale.close();
  }
});

test("List converts an existing task with its comment, attachment and children to a subtask", async () => {
  const page = adminPage;
  const target = await createProject(server, adminJar, workspaceId, "Task conversion", "workspace");
  const section = await api<{ section: { id: string } }>(server.baseURL,
    `/api/v1/projects/${target.id}/sections`, { method: "POST", jar: adminJar, json: { name: "Destination" } });
  const sectionId = section.data.section.id;
  const parent = await createTask(server, adminJar, target.id, { title: "Release", sectionId });
  const source = await createTask(server, adminJar, target.id, { title: "Review assets" });
  const leaf = await createTask(server, adminJar, target.id, { title: "Existing child", parentTaskId: source.id });
  const sourceRow = page.locator(`[data-task-row="${source.id}"]`);
  const openSource = () => sourceRow.locator("[data-list-open-task]").click();
  await page.reload();
  await page.locator("[data-workspace-select]").selectOption(workspaceId);
  await page.locator(`[data-project-id="${target.id}"]`).click();
  await openSource();
  const pane = page.locator("aside[data-task-pane]");
  const timeline = pane.locator("timeline-kit");
  const body = "Keep this review comment after changing the parent.";
  await timeline.locator("[data-comment-mode=markdown]").click();
  await timeline.locator("[part~='composer'] textarea").fill(body);
  await timeline.locator("[part~='submit-button']").click();
  await expect(timeline.locator("[part~='comment']")).toContainText(body);
  const commentList = () => page.request.get(`/api/v1/tasks/${source.id}/comments`);
  const commentId = (await (await commentList()).json()).comments[0].id;
  const bytes = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082", "hex");
  await pane.locator("[data-pane-group=related] > summary").click();
  await pane.locator("[data-task-pane-attachment-input]").setInputFiles({ name: "review.png", mimeType: "image/png", buffer: bytes });
  const attachment = pane.locator("[data-attachment-id]");
  await expect(attachment).toBeVisible();
  const attachmentId = await attachment.getAttribute("data-attachment-id");
  await pane.locator("[data-task-pane-close]").click();

  await sourceRow.locator("[data-inline-edit-title]").click({ button: "right" });
  await page.locator("[data-list-convert]").click();
  const dialog = page.locator(`dialog[data-list-reparent="${source.id}"]`);
  const picker = dialog.getByRole("combobox");
  await expect(picker.locator(`option[value="${parent.id}"]`)).toHaveCount(1);
  await expect(picker.locator(`option[value="${source.id}"], option[value="${leaf.id}"]`)).toHaveCount(0);
  await picker.selectOption(parent.id);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toHaveCount(0);
  await expect(sourceRow).toHaveClass(/prood-subtask-row/);
  await page.reload();
  const destination = page.locator(`tbody[data-list-group="${sectionId}"] [data-inline-edit-title]`);
  await expect(destination).toHaveText(["Release", "Review assets", "Existing child"]);
  await page.locator(`[data-subtask-toggle="${parent.id}"]`).click();
  await expect(sourceRow).toHaveCount(0);
  await page.locator(`[data-subtask-toggle="${parent.id}"]`).click();
  await openSource();
  await expect(pane.locator("[data-task-pane-public-id]")).toHaveText(source.id);
  await expect(pane.locator(`[data-task-pane-parent-crumb="${parent.id}"]`)).toContainText(parent.title);
  await expect(timeline.locator("[part~='comment']")).toContainText(body);
  const comments = await commentList();
  expect((await comments.json()).comments.map((c: { id: string }) => c.id)).toEqual([commentId]);
  await expect(pane.locator(`[data-attachment-id="${attachmentId}"]`)).toContainText("review.png");
  const downloaded = await page.request.get(`/api/v1/attachments/${attachmentId}`);
  expect(await downloaded.body()).toEqual(bytes);

  const patch = (id: string, parentTaskId: string, expectedVersion: number) =>
    api(server.baseURL, `/api/v1/tasks/${id}`, { method: "PATCH", jar: adminJar, json: { parentTaskId, expectedVersion } });
  expect((await patch(parent.id, leaf.id, parent.version)).status).toBe(400);
  expect((await patch(source.id, parent.id, source.version)).status).toBe(409);
  const outside = await createTask(server, adminJar, project.id, { title: "Other project" });
  expect((await patch(parent.id, outside.id, parent.version)).status).toBe(404);

  // Concurrent opposite moves must serialize to a tree.
  const left = await createTask(server, adminJar, target.id, { title: "Left" });
  const right = await createTask(server, adminJar, target.id, { title: "Right" });
  const moves = await Promise.all([patch(left.id, right.id, left.version), patch(right.id, left.id, right.version)]);
  expect(moves.map((move) => move.status).sort()).toEqual([200, 400]);
});

test("List keeps one workspace frame and aligned headings across themes and widths", async () => {
  const target = await createProject(server, adminJar, workspaceId, "List layout", "workspace");
  const { data } = await api<{ section: { id: string } }>(
    server.baseURL, `/api/v1/projects/${target.id}/sections`,
    { method: "POST", jar: adminJar, json: { name: "Planning" } },
  );
  for (let i = 1; i <= 6; i++) {
    await createTask(server, adminJar, target.id, { title: `Task ${i}`, sectionId: data.section.id });
  }

  const page = await adminContext.newPage();
  try {
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${target.id}&view=list`);
    const panel = page.locator(".prood-list-panel");
    const rows = panel.locator("[data-task-row]");
    await expect(rows).toHaveCount(6);
    const wrap = panel.locator("[data-list-scroll]");
    const section = panel.locator(`[data-section-header="${data.section.id}"]`);
    const frame = page.locator(".prood-content-pane");
    await expect(frame).toHaveCSS("border-left-style", "solid");
    for (const inner of [panel, wrap]) {
      await expect(inner).toHaveCSS("border-left-width", "0px");
      await expect(inner).toHaveCSS("border-radius", "0px");
    }
    const left = (await page.locator('[data-builtin-view-tab="list"]').boundingBox())!.x;
    for (const element of [panel.locator("h1"), panel.locator(".prood-list-add"), wrap, panel.locator("table")]) {
      expect(Math.abs((await element.boundingBox())!.x - left)).toBeLessThanOrEqual(2);
    }
    expect(Math.abs(left - (await frame.boundingBox())!.x - 24)).toBeLessThanOrEqual(2);
    expect((await rows.first().boundingBox())!.y).toBeLessThanOrEqual(280);
    await expect(rows.last()).toBeInViewport({ ratio: 1 });

    for (const theme of ["light", "dark"]) {
      if (await page.locator("html").getAttribute("data-theme") !== theme) {
        await toggleSidebarTheme(page);
      }
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const surface = await frame.evaluate(el => getComputedStyle(el).backgroundColor);
      await expect(panel.locator("thead th").first()).toHaveCSS("background-color", surface);
      await expect(section.locator("td")).toHaveCSS("background-color", surface);
      await section.hover();
      await expect(section.locator("[data-section-actions]")).toHaveCSS("opacity", "1");
      const cell = rows.first().locator("th");
      const normal = await cell.evaluate(el => getComputedStyle(el).backgroundColor);
      await rows.first().hover();
      await expect(cell).not.toHaveCSS("background-color", normal);
      await rows.first().locator("[data-list-grip]").click();
      await expect(rows.first()).toHaveClass(/is-selected/);
      await page.keyboard.press("ArrowRight");
      const title = rows.first().locator("[data-inline-edit-title]");
      await expect(title).toBeFocused();
      await expect(title).toHaveCSS("outline-style", "solid");
      await rows.last().hover();
      await expect(cell).not.toHaveCSS("background-color", normal);
      await page.keyboard.press("Escape");
      await expect(rows.first()).not.toHaveClass(/is-selected/);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(rows.first()).toHaveCSS("border-inline-start-width", "0px");
    await expect(rows.first()).toHaveCSS("border-bottom-style", "solid");
    await expect(wrap).toHaveCSS("overflow-x", "auto");
  } finally {
    await page.close();
  }
});

test("List renames and moves the unassigned group without reassigning its tasks", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Section heading", "workspace");
  const section = await api<{ section: { id: string } }>(server.baseURL,
    `/api/v1/projects/${target.id}/sections`, { method: "POST", jar: adminJar, json: { name: "Plan" } });
  const plan = section.data.section.id;
  const task = await createTask(server, adminJar, target.id, { title: "Unassigned" });
  const page = await adminContext.newPage();
  try {
    await trackPage(page);
    await page.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${target.id}&view=list`);
    const header = page.locator('[data-section-name="none"]');
    const names = page.locator("[data-section-name]");
    await header.click();
    const input = page.locator('[data-section-rename-input="none"]');
    await input.fill("受信トレイ");
    await input.press("Enter");
    await expect(names).toHaveText(["Plan", "受信トレイ"]);
    await page.locator('[data-section-actions="none"]').click();
    await expect(page.locator('[data-section-delete="none"]')).toHaveCount(0);
    await page.locator('[data-section-move-up="none"]').click();
    await expect(names).toHaveText(["受信トレイ", "Plan"]);
    await page.reload();
    await expect(names).toHaveText(["受信トレイ", "Plan"]);
    const body = page.locator('[data-list-group="none"]');
    await expect(body.locator(`[data-task-row="${task.id}"]`)).toBeVisible();
    await body.locator("[data-section-quick-open]").click();
    const quick = body.locator("[data-section-quick-add]");
    await quick.fill("Inbox addition");
    await quick.press("Enter");
    await expect(body.locator("[data-inline-edit-title]")).toHaveText(["Unassigned", "Inbox addition"]);
    await page.keyboard.press("Escape");
    const saved = page.waitForResponse(res => res.url().endsWith("/reorder") && res.url().includes("/sections/"));
    await page.locator('[data-section-grip="none"]').dragTo(page.locator(`[data-section-header="${plan}"]`),
      { targetPosition: { x: 80, y: 28 } });
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(names).toHaveText(["Plan", "受信トレイ"]);
    await expect(body.locator("[data-inline-edit-title]")).toHaveText(["Unassigned", "Inbox addition"]);
    expect((await getTask(server, adminJar, task.id)).task).toMatchObject({ sectionId: null, version: task.version });
  } finally {
    await page.close();
  }
});

test("List keeps compact row actions stable, places the caret and returns focus to the originating cell", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Row interactions", "workspace");
  const prefix = "設計👩‍💻";
  const name = prefix + "資料レビュー";
  const parent = await createTask(server, adminJar, target.id, { title: name });
  await createTask(server, adminJar, target.id, { title: "確認する", parentTaskId: parent.id });
  const longName = "プロジェクトの準備とスケジュール確認".repeat(5);
  const other = await createTask(server, adminJar, target.id, { title: longName });
  const page = await adminContext.newPage();
  try {
    await trackPage(page);
    await page.goto(server.baseURL + "/?workspace=" + workspaceId + "&project=" + target.id + "&view=list");
    const row = page.locator('[data-task-row="' + parent.id + '"]');
    const title = row.locator("[data-inline-edit-title]");
    const input = row.locator("[data-inline-title-input]");
    const status = row.locator("[data-inline-edit-status]");
    await expect(title).toHaveText(name);
    for (const width of [1309, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await page.mouse.move(0, 0);
      const left = (await page.locator(".prood-content-pane").boundingBox())!.x;
      const x = (await title.boundingBox())!.x;
      const textOffset = x + await title.evaluate(b => parseFloat(getComputedStyle(b).paddingLeft)) - left;
      expect(textOffset).toBeGreaterThanOrEqual(80);
      expect(textOffset).toBeLessThanOrEqual(92.5);
      const height = (await row.boundingBox())!.height;
      expect(height).toBeGreaterThanOrEqual(36);
      expect(height).toBeLessThanOrEqual(38);
      const child = page.locator('[data-task-depth="1"]');
      expect((await child.boundingBox())!.height).toBeLessThanOrEqual(38);
      const actions = row.locator(".prood-row-actions");
      await expect(actions).toHaveCSS("opacity", "0");
      await title.hover();
      await expect(actions).toHaveCSS("opacity", "1");
      await expect(row.locator(".prood-cell-edit-btn")).toHaveCount(0);
      for (const field of ["status", "start", "progress"]) {
        const button = row.locator(`[data-inline-edit-${field}]`);
        await button.hover();
        expect(await button.evaluate(el => getComputedStyle(el, "::before").content)).toBe("none");
      }
      await expect(status).toHaveCSS("opacity", "1");
      expect(Math.abs((await title.boundingBox())!.x - x)).toBeLessThanOrEqual(1);
      expect(Math.abs((await row.boundingBox())!.height - height)).toBeLessThanOrEqual(1);
    }
    const menu = row.locator("[data-list-row-actions]");
    await menu.click();
    await expect(page.locator("[data-list-context-menu]")).toBeVisible();
    await menu.click();
    await expect(page.locator("[data-list-context-menu]")).toBeHidden({ timeout: 1500 });
    const long = page.locator('[data-inline-edit-title="' + other.id + '"]');
    expect(await long.evaluate(b => b.scrollWidth > b.clientWidth)).toBe(true);
    await long.press("ArrowLeft");
    await long.focus();
    expect(await long.evaluate(b => b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight)).toBe(true);

    const x = await title.evaluate((button, end) => {
      const range = document.createRange();
      range.setStart(button.firstChild!, 0);
      range.setEnd(button.firstChild!, end);
      return range.getBoundingClientRect().right - button.getBoundingClientRect().left;
    }, prefix.length);
    const before = (await title.boundingBox())!;
    await title.dblclick({ position: { x: Math.round(x), y: 13 } });
    await expect(input).toBeFocused();
    expect(Math.abs((await input.boundingBox())!.x - before.x)).toBeLessThanOrEqual(1);
    await page.keyboard.insertText("の");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(input).toHaveValue(prefix + "の資料レビュー");
    await input.press("Escape");
    await expect(title).toHaveText(name);
    await expect(title).toBeFocused();

    await row.locator("[data-task-start]").click({ position: { x: 4, y: 5 } });
    await expect(row.locator("[data-inline-start-input]")).toBeFocused();
    await row.locator("[data-task-progress-cell]").click();
    await expect(row.locator("[data-inline-progress-input]")).toBeFocused();
    await row.locator("[data-task-status]").click();
    await expect(row.locator("[data-inline-status-select]")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(status).toBeFocused();
    await page.keyboard.down("Tab");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Tab");
    await page.locator("[data-task-pane-close]").click();
    await expect(status).toBeFocused();
    await row.press("Space");
    await page.locator("[data-task-pane-close]").click();
    await expect(row).toBeFocused();
    await row.press("Control+ArrowDown");
    await expect(page.locator("[data-task-row]").first()).toHaveAttribute("data-task-row", other.id);
  } finally {
    await page.close();
  }
});

test("List compares names and due dates with the pane without changing the user's columns", async () => {
  const project = await createProject(server, adminJar, workspaceId, "Compare dates", "workspace");
  const task = await createTask(server, adminJar, project.id, {
    title: "デザインレビュー", startOn: "2026-12-14", dueOn: "2026-12-16",
  });
  const child = await createTask(server, adminJar, project.id, {
    parentTaskId: task.id, title: "確認", dueOn: "2026-12-18",
  });
  const page = await adminContext.newPage();
  try {
    await trackPage(page);
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.goto(server.baseURL + "/?workspace=" + workspaceId + "&project=" + project.id + "&view=list");
    const panel = page.locator(".prood-list-panel");
    const table = panel.locator("[data-list-scroll]");
    const row = panel.locator('[data-task-row="' + task.id + '"]');
    const pane = page.locator("[data-task-pane]");
    const title = pane.locator("[data-task-pane-title]");
    const due = pane.locator("[data-task-pane-due]");
    const close = pane.locator("[data-task-pane-close]");
    const more = pane.locator("[data-task-pane-more]");
    const open = row.locator("[data-list-open-task]");
    const columns = panel.locator("[data-list-col-header]");
    const layout = () => columns.evaluateAll(cells => cells.map(c =>
      [c.getAttribute("data-list-col-header"), c.getBoundingClientRect().width]));
    await expect(open).toBeAttached();
    const original = await layout();
    const initialTop = (await row.boundingBox())!.y;
    await open.click();
    await expect(title).toHaveValue(task.title);
    expect(await layout()).toEqual(original);
    await expect(page.locator("[data-task-pane-backdrop]")).toBeVisible();
    await more.click();
    await pane.locator("[data-task-pane-more-compare]").click();
    await expect(pane).toHaveClass(/is-comparing/);
    for (const width of [1440, 1309]) {
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(async () => Math.abs((await pane.boundingBox())!.x - (width - 472))).toBeLessThan(1);
      const right = (await pane.boundingBox())!.x;
      for (const el of [table, panel.locator(".prood-list-toolbar"), row.locator("[data-inline-edit-title]"),
        row.locator("[data-task-due]"), row.locator("[data-task-assignee]")]) {
        await expect(el).toBeInViewport({ ratio: 1 });
        const rect = (await el.boundingBox())!;
        expect(rect.x + rect.width, `List content fits beside the pane at ${width}px`).toBeLessThanOrEqual(right + 1);
      }
      expect(await table.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(Math.abs((await row.boundingBox())!.y - initialTop)).toBeLessThan(1);
      for (const field of [title, pane.locator("[data-task-pane-assignee]"), due,
        pane.locator("[data-task-pane-status]")]) {
        await expect(field).toBeInViewport({ ratio: 1 });
      }
    }
    await expect(due).toHaveValue("2026-12-16");
    await expect(row.locator("[data-task-due]")).toHaveText("2026-12-16");
    await expect(row.locator("[data-task-start]")).toBeHidden();
    await row.locator("[data-inline-edit-title]").press("ArrowRight");
    await expect(row.locator("[data-inline-edit-assignee]")).toBeFocused();
    await row.locator("[data-inline-edit-assignee]").press("ArrowRight");
    await expect(row.locator("[data-inline-edit-due]")).toBeFocused();
    await expect(pane.locator("[data-task-pane-public-id]")).toBeHidden();
    await more.click();
    await expect(pane.locator("[data-task-pane-public-id]")).toHaveText(task.id);
    await expect(pane.locator("[data-task-pane-version]")).toBeVisible();
    await expect(pane.locator("[data-task-pane-more-copy-id]")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    const save = pane.locator("[data-task-pane-save]");
    await expect(save).toBeHidden();
    // An invalid title must keep grouped changes local until corrected or discarded.
    await title.fill("");
    await pane.locator("[data-task-pane-clear-due]").click();
    await expect(due).toHaveValue("");
    await expect(save).toBeInViewport();
    await pane.locator('[data-task-pane-step="1"]').click();
    await expect(page.locator("[data-task-pane-leave-continue]")).toBeFocused();
    await expect(title).toHaveValue("");
    await page.locator("[data-task-pane-leave-continue]").click();
    await pane.locator("[data-task-pane-discard]").click();
    await expect(due).toHaveValue("2026-12-16");
    await expect(title).toHaveValue(task.title);
    await pane.locator("[data-pane-group=fields] > summary").click();
    await pane.locator("[data-task-pane-start]").fill("2026-12-15");
    await due.fill("2026-12-17");
    await pane.locator("[data-task-pane-timeline-section]").scrollIntoViewIfNeeded();
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(save).toBeHidden();
    await expect(row.locator("[data-task-due]")).toHaveText("2026-12-17");
    await pane.locator("[data-pane-group=fields] > summary").click();
    await page.setViewportSize({ width: 1440, height: 800 });
    await more.click();
    await pane.locator("[data-task-pane-more-compare]").click();
    await expect(pane).not.toHaveClass(/is-comparing/);
    await pane.locator("[data-task-pane-expand]").click();
    await expect.poll(async () => (await pane.boundingBox())!.x).toBe(0);
    expect(await layout()).toEqual(original);
    await pane.locator("[data-task-pane-expand]").click();
    await expect.poll(async () => (await pane.boundingBox())!.x).toBe(824);
    await pane.locator("[data-pane-group=related] > summary").click();
    await pane.locator("[data-task-pane-subtask]").click();
    await expect(title).toHaveValue(child.title);
    await expect(due).toHaveValue("2026-12-18");
    await close.click();
    await expect(panel.locator('[data-task-row="' + child.id + '"]')).toBeFocused();
    expect(await layout()).toEqual(original);

    // A column preference survives reopening the task overlay.
    await panel.locator("[data-list-columns-toggle]").click();
    await panel.locator('[data-list-column-toggle="dueOn"]').uncheck();
    await panel.locator("[data-list-columns-toggle]").click();
    await expect(row.locator("[data-task-due]")).toHaveCount(0);
    await open.click();
    await expect(due).toHaveValue("2026-12-17");
    await expect(row.locator("[data-task-due]")).toHaveCount(0);
    await pane.locator("[data-pane-group=fields] > summary").click();
    for (const width of [1024, 390]) {
      await page.setViewportSize({ width, height: 800 });
      // The responsive list remounts when leaving the comparison breakpoint.
      await expect.poll(async () => {
        const [list, detail] = await Promise.all([table.boundingBox(), pane.boundingBox()]);
        return list && detail ? list.x + list.width - detail.x : 0;
      }).toBeGreaterThan(0);
      await pane.locator(".prood-task-pane-actions-section").scrollIntoViewIfNeeded();
      await expect(close).toBeInViewport({ ratio: 1 });
      await more.click();
      await expect(pane.locator("[data-task-pane-public-id]")).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
    }
    await close.click();
    await expect(row.locator("[data-task-due]")).toHaveCount(0);
  } finally {
    await page.close();
  }
});

test("Touch selection survives parent to child navigation at the same scroll position", async ({ browser }) => {
  const project = await createProject(server, adminJar, workspaceId, "Long list", "workspace");
  for (let i = 0; i < 24; i++) await createTask(server, adminJar, project.id, { title: "Item " + i });
  const parent = await createTask(server, adminJar, project.id, { title: "Parent", dueOn: "2026-12-14" });
  const child = await createTask(server, adminJar, project.id, { title: "Child", parentTaskId: parent.id });
  const page = await browser.newPage({
    hasTouch: true, storageState: await adminContext.storageState(), viewport: { width: 1440, height: 800 },
  });
  try {
    await trackPage(page);
    await page.goto(server.baseURL + "/?workspace=" + workspaceId + "&project=" + project.id + "&view=list");
    const row = page.locator('[data-task-row="' + parent.id + '"]');
    await row.locator("[data-list-grip]").tap();
    await expect(row).toHaveClass(/is-selected/);
    await expect(row.locator("[data-subtask-toggle]")).toHaveAttribute("aria-expanded", "true");
    const top = await page.evaluate(() => scrollY);
    expect(top).toBeGreaterThan(0);
    const open = row.locator("[data-list-open-task]");
    const close = page.locator("[data-task-pane-close]");
    await open.tap();
    await page.locator("[data-task-pane-subtask]").tap();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue(child.title);
    await close.tap();
    await expect(page.locator('[data-task-row="' + child.id + '"]')).toBeFocused();
    await expect(row).toHaveClass(/is-selected/);
    expect(Math.abs(await page.evaluate(() => scrollY) - top)).toBeLessThan(2);
    await open.tap();
    await page.setViewportSize({ width: 390, height: 800 });
    const due = page.locator("[data-task-pane-due]");
    await due.tap();
    const calendar = page.locator("[data-quick-picker]");
    await expect(calendar.locator('[data-quick-day="2026-12-14"]')).toHaveAttribute("aria-pressed", "true");
    await calendar.locator(".prood-icon-btn").tap();
    await expect(page.locator("[data-quick-calendar]")).toBeFocused();
    await page.locator("[data-task-pane-title]").fill("");
    await page.locator("[data-task-pane-clear-due]").tap();
    await expect(page.locator("[data-task-pane-save]")).toBeInViewport();
    await page.locator("[data-task-pane-discard]").tap();
    await expect(due).toHaveValue("2026-12-14");
    await close.tap();
    for (const width of [390, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      const footer = page.locator("[data-subtask-quick-open]");
      await footer.tap();
      await expect(page.locator("[data-subtask-quick-add]")).toBeFocused();
      const cancel = page.locator("[data-inline-subtask-form] button").last();
      await expect(cancel).toBeInViewport({ ratio: 0.99 });
      await cancel.tap();
      await expect(footer).toBeVisible();
    }
  } finally {
    await page.close();
  }
});

test("List subtask footer separates nested drafts, skips navigation and appends in order during pane changes", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Nested list", "workspace");
  const parent = await createTask(server, adminJar, target.id, { title: "Parent" });
  const first = await createTask(server, adminJar, target.id, { title: "One", parentTaskId: parent.id });
  const nested = await createTask(server, adminJar, target.id, { title: "Nested", parentTaskId: first.id });
  const last = await createTask(server, adminJar, target.id, { title: "Two", parentTaskId: parent.id });
  const next = await createTask(server, adminJar, target.id, { title: "Next" });
  const page = await adminContext.newPage();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await trackPage(page);
    const url = server.baseURL + "/?workspace=" + workspaceId + "&project=" + target.id + "&view=list";
    await page.goto(url);
    const row = (id: string) => page.locator('[data-task-row="' + id + '"]');
    const foot = (id: string) => page.locator('[data-subtask-quick-open="' + id + '"]');
    const tail = page.locator('[data-subtask-quick-add="' + parent.id + '"]');
    const head = page.locator('[data-list-insertion="' + parent.id + '"]');
    const titles = page.locator('[data-task-depth="1"] [data-inline-edit-title]');
    await expect(page.locator("[data-subtask-footer]")).toHaveCount(2);
    await expect(page.locator('[data-task-row="' + nested.id + '"] + tr [data-subtask-quick-open]')).toHaveAccessibleName(/One/);
    await expect(page.locator('[data-task-row="' + last.id + '"] + tr [data-subtask-quick-open]')).toHaveAccessibleName(/Parent/);
    await row(nested.id).press("ArrowDown");
    await expect(row(last.id)).toBeFocused();
    await row(last.id).press("ArrowDown");
    await expect(row(next.id)).toBeFocused();
    await row(nested.id).locator("[data-list-grip]").click();
    await row(next.id).locator("[data-list-grip]").click({ modifiers: ["Shift"] });
    await expect(page.locator("[data-task-row].is-selected")).toHaveCount(3);
    await page.keyboard.press("Escape");
    await row(parent.id).locator("[data-subtask-toggle]").click();
    await expect(page.locator("[data-subtask-footer]")).toHaveCount(0);
    await row(parent.id).locator("[data-subtask-toggle]").click();
    await foot(first.id).click();
    await expect(page.locator("[data-subtask-quick-add]")).toHaveAccessibleName(/One/);
    await page.keyboard.press("Escape");
    await expect(foot(first.id)).toBeFocused();
    await foot(parent.id).click();
    await expect(tail).toBeFocused();
    await tail.fill("Three");
    await row(parent.id).locator("[data-inline-add-subtask]").click();
    await head.fill("Zero");
    await page.locator("[data-section-quick-open]").first().click();
    await page.locator("[data-section-quick-add]").fill("Section draft");
    await row(parent.id).locator("[data-inline-add-subtask]").click();
    await expect(head).toHaveValue("Zero");
    await head.press("Enter");
    await expect(titles).toHaveText(["Zero", "One", "Two"]);
    await head.press("Escape");
    await foot(parent.id).click();
    await expect(page.locator(".prood-inline-quick-add-row")).toHaveCount(1);
    await expect(tail).toHaveValue("Three");
    await page.route("**/projects/" + target.id + "/tasks", async route => {
      if (route.request().method() === "POST") await gate;
      await route.continue();
    });
    await tail.press("Enter");
    for (const name of ["Four", "Five"]) {
      await expect(tail).toBeFocused();
      await tail.fill(name);
      await tail.press("Enter");
    }
    const pending = page.locator("[data-section-submission]");
    await expect(pending).toHaveCount(3);
    const open = row(parent.id).locator("[data-list-open-task]");
    await open.click();
    const paneChildren = page.locator("[data-task-pane-subtask]");
    await expect(paneChildren).toHaveText(["Zero", "One", "Two"]);
    await page.locator("[data-task-pane-close]").click();
    await open.click();
    await expect(pending).toHaveCount(3);
    await expect(paneChildren).toHaveCount(3);
    release();
    const expected = ["Zero", "One", "Two", "Three", "Four", "Five"];
    await expect(pending).toHaveCount(0);
    await expect(titles).toHaveText(expected);
    await expect(paneChildren).toHaveText(expected);
    await page.locator("[data-task-pane-close]").click();
    await page.locator("[data-section-quick-open]").first().click();
    await expect(page.locator("[data-section-quick-add]")).toHaveValue("Section draft");
    await page.reload();
    await expect(titles).toHaveText(expected);
    await expect(page.locator("[data-task-row]")).toHaveCount(9);
    const saved = await api<{ tasks: { title: string; parentTaskId: string | null }[] }>(
      server.baseURL, "/api/v1/projects/" + target.id + "/tasks", { jar: adminJar });
    expect(saved.data.tasks.filter(t => t.parentTaskId === parent.id).map(t => t.title)).toEqual(expected);
  } finally {
    release();
    await page.close();
  }
});

test("List subtask footer validates required fields and retries a lost response exactly once", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Required fields", "workspace");
  const path = "/api/v1/projects/" + target.id;
  const field = await api<{ field: { id: string } }>(server.baseURL, path + "/custom-fields", {
    method: "POST", jar: adminJar, json: { name: "Code", fieldType: "text", required: true },
  });
  const code = field.data.field.id;
  const customFields = { [code]: "initial" };
  const parent = await createTask(server, adminJar, target.id, { title: "Parent", customFields });
  await createTask(server, adminJar, target.id, { title: "Child", parentTaskId: parent.id, customFields });
  const page = await adminContext.newPage();
  try {
    const requests: Record<string, unknown>[] = [];
    await page.route("**" + path + "/tasks", async route => {
      if (route.request().method() === "POST") {
        requests.push(route.request().postDataJSON());
        if (requests.length === 1) {
          // The server committed the child but the browser never received the result.
          const saved = await route.fetch();
          expect(saved.status()).toBe(201);
          await route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE" } } });
          return;
        }
      }
      await route.continue();
    });
    await page.goto(server.baseURL + "/?workspace=" + workspaceId + "&project=" + target.id + "&view=list");
    await page.locator("[data-subtask-quick-open]").click();
    const title = page.locator("[data-subtask-quick-add]");
    const input = page.locator("[data-inline-subtask-form] [data-create-cf-input]");
    await title.fill("Retry child");
    await title.press("Enter");
    await expect(input).toBeFocused();
    expect(requests).toHaveLength(0);
    await input.fill("ABC");
    await input.press("Enter");
    const retry = page.locator("[data-section-submission] button");
    await expect(retry).toBeVisible();
    await input.fill("Changed draft");
    await retry.click();
    await expect(page.locator("[data-section-submission]")).toHaveCount(0);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ idempotencyKey: expect.any(String), parentTaskId: parent.id, customFields: { [code]: "ABC" } });
    expect(requests[1]).toEqual(requests[0]);
    await page.reload();
    await expect(page.locator('[data-task-depth="1"] [data-inline-edit-title]')).toHaveText(["Child", "Retry child"]);
    const saved = await api<{ tasks: { title: string; parentTaskId: string; customFields: Record<string, string> }[] }>(
      server.baseURL, path + "/tasks", { jar: adminJar });
    expect(saved.data.tasks.filter(t => t.title === "Retry child")).toMatchObject([
      { parentTaskId: parent.id, customFields: { [code]: "ABC" } },
    ]);
  } finally {
    await page.close();
  }
});

test("Compact bulk bar targets only the selected rows and stays inside the list with details open", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Bulk controls", "workspace");
  const ids: string[] = [];
  for (let i = 1; i <= 18; i++) {
    ids.push((await createTask(server, adminJar, target.id, { title: "Item " + i })).id);
  }
  const page = await adminContext.newPage();
  try {
    await trackPage(page);
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.goto(server.baseURL + "/?workspace=" + workspaceId + "&project=" + target.id + "&view=list");
    const rows = page.locator("[data-task-row]");
    const grip = page.locator("[data-list-grip]");
    const bar = page.locator("[data-bulk-bar]");
    const menu = page.locator("[data-bulk-more]");
    const live = page.locator("[data-list-selection-status]");
    await expect(rows).toHaveCount(18);
    await expect(rows.first()).toBeVisible();
    const y = (await rows.first().boundingBox())!.y;
    await grip.first().click();
    await grip.nth(2).click({ modifiers: ["Shift"] });
    await expect(live).toHaveText("3 selected");
    await grip.nth(1).click({ modifiers: ["ControlOrMeta"] });
    await expect(live).toHaveText("2 selected");
    await expect(bar).toHaveAccessibleName("2 selected");
    await expect(page.locator("[data-task-row].is-selected [data-inline-edit-title]")).toHaveText(["Item 1", "Item 3"]);
    await expect(rows.nth(1)).not.toHaveAccessibleName(/Selected/);
    await expect(rows.nth(2)).toHaveAccessibleName(/Selected/);
    expect((await rows.first().boundingBox())!.y).toBe(y);
    const checkBar = async () => {
      const box = (await bar.boundingBox())!;
      const list = (await page.locator("[data-list-scroll]").boundingBox())!;
      expect(box.width).toBeLessThanOrEqual(560);
      expect(box.height).toBeLessThanOrEqual(56);
      expect(Math.abs(box.x + box.width / 2 - list.x - list.width / 2)).toBeLessThan(2);
    };
    await checkBar();
    await rows.first().locator("[data-list-open-task]").click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue("Item 1");
    await checkBar();
    await page.locator("[data-task-pane-close]").click();
    await expect(page.locator("[data-bulk-delete]")).toBeHidden();
    await menu.click();
    await expect(page.locator("[data-bulk-status]")).toBeVisible();
    await page.locator("[data-bulk-delete]").click();
    await expect(page.locator("[data-bulk-delete]")).toHaveText("Confirm delete");
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await menu.click();
    await expect(page.locator("[data-bulk-delete]")).toHaveText("Delete");
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const last = (await rows.last().boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
    const request = page.waitForRequest(req => req.url().endsWith("/tasks/bulk") && req.method() === "POST");
    await page.locator("[data-bulk-complete]").click();
    expect((await request).postDataJSON()).toMatchObject({ action: "complete", taskIds: [ids[0], ids[2]] });
    await expect(bar).toHaveCount(0);
    await page.reload();
    await expect(rows).toHaveCount(18);
    await page.locator('[data-list-tool="filter"]').click();
    await page.locator('[data-quick-filter="incomplete"]').click();
    await expect(rows).toHaveCount(16);
    await expect(rows.first()).toHaveAttribute("data-task-row", ids[1]!);
    await page.locator("[data-task-filter-reset]").click();
    await expect(rows).toHaveCount(18);
    await page.keyboard.press("Escape");

    const pair = async () => {
      await grip.first().click();
      await grip.nth(2).click({ modifiers: ["ControlOrMeta"] });
      await expect(bar).toHaveAccessibleName("2 selected");
    };
    await pair();
    await menu.click();
    await page.locator("[data-bulk-reopen]").click();
    await expect(bar).toHaveCount(0);
    await pair();
    await page.locator("[data-bulk-assignee]").focus();
    await page.locator("[data-bulk-assignee]").selectOption(adminUserId);
    await expect(bar).toHaveCount(0);
    const status = target.statuses.find(item => item.category !== "done")!;
    await pair();
    await menu.click();
    await page.locator("[data-bulk-status]").selectOption(status.id);
    await expect(bar).toHaveCount(0);
    const saved = await api<{ tasks: { id: string; assigneeId: string | null; statusId: string; completedAt: string | null }[] }>(
      server.baseURL, "/api/v1/projects/" + target.id + "/tasks", { jar: adminJar });
    expect(saved.data.tasks.filter(task => task.assigneeId === adminUserId)).toMatchObject([
      { id: ids[0], statusId: status.id, completedAt: null },
      { id: ids[2], statusId: status.id, completedAt: null },
    ]);
  } finally {
    await page.close();
  }
});

test("Compact list filters reveal individual conditions, cancel drafts and reset an empty result", async () => {
  const target = await createProject(server, adminJar, workspaceId, "Filter controls", "workspace");
  const parent = await createTask(server, adminJar, target.id, { title: "Parent" });
  await createTask(server, adminJar, target.id, { title: "Child", parentTaskId: parent.id });
  const page = await adminContext.newPage();
  try {
    await trackPage(page);
    await page.goto(server.baseURL + "/?workspace=" + workspaceId + "&project=" + target.id + "&view=list");
    const rows = page.locator("[data-task-row]");
    const toggle = page.locator('[data-list-tool="filter"]');
    const panel = page.locator('[data-list-panel="filter"]');
    const add = panel.locator("[data-filter-add]");
    const apply = panel.locator("[data-list-apply]");
    const choose = async (key: string) => {
      await add.click();
      await panel.locator('[data-filter-choice="' + key + '"]').click();
    };
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toBeVisible();
    const top = (await rows.first().boundingBox())!.y;
    await toggle.click();
    await expect(panel.locator("select")).toHaveCount(0);
    await expect(panel.locator("[data-quick-filter]")).toHaveCount(7);
    await expect(apply).toBeHidden();
    await add.click();
    await expect(panel.locator("[data-filter-choice]")).toHaveCount(9);
    await expect(panel.locator('[data-filter-choice="source"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    await choose("includeSubtasks");
    const include = panel.locator('[data-task-filter="includeSubtasks"]');
    await expect(include).toBeChecked();
    await include.uncheck();
    await choose("completion");
    await expect(panel.locator("select")).toHaveCount(1);
    await panel.locator("select").selectOption("completed");
    await expect(rows).toHaveCount(2);
    expect((await rows.first().boundingBox())!.y).toBe(top);
    await panel.locator('[data-filter-row="completion"] button').click();
    await apply.click();
    await expect(rows).toHaveCount(1);
    await expect(page).toHaveURL(/includeSubtasks=false/);
    await toggle.click();
    await expect(panel.locator('[data-filter-chip="includeSubtasks"]')).toBeVisible();
    await expect(panel.locator("select")).toHaveCount(0);
    await choose("completion");
    await panel.locator("select").selectOption("completed");
    await apply.click();
    await expect(rows).toHaveCount(0);
    await toggle.click();
    await expect(panel.locator("[data-filter-chip]")).toHaveCount(2);
    await panel.locator("[data-task-filter-reset]").click();
    await expect(rows).toHaveCount(2);
    await expect(panel.locator("[data-filter-chip]")).toHaveCount(0);
    await expect(panel.locator("select")).toHaveCount(0);
    await panel.locator('[data-quick-filter="today"]').click();
    await expect(rows).toHaveCount(0);
    await panel.locator('[data-filter-chip="dueBucket"]').click();
    await expect(rows).toHaveCount(2);
  } finally {
    await page.close();
  }
});
