import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, bootstrapAdmin, createProject, createTask,
  createWorkspace, getTask, startE2EServer, todayIso,
} from "./helpers.js";

async function login(page: Page, url: string) {
  await page.goto(url);
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Built-in board shares filters, opens matching children and protects hidden siblings", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Board filters", "board-filters");
    const project = await createProject(server, jar, ws.id, "Release");
    const add = (title: string, fields = {}) => createTask(server, jar, project.id, { title, ...fields });
    const parent = await add("Parent without a date");
    const hidden = await add("Hidden sibling");
    const due = await add("Scheduled", { dueOn: todayIso() });
    const child = await add("Review child", { parentTaskId: parent.id, dueOn: todayIso() });
    const other = await add("Undated child", { parentTaskId: parent.id });
    await login(page, server.baseURL);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
    await expect(page.locator(`[data-task-row="${due.id}"]`)).toBeVisible();
    await page.click("[data-list-tool=filter]");
    await page.click("[data-quick-filter=this_week]");
    await expect(page.locator(`[data-task-row="${hidden.id}"]`)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.click("[data-nav-view=board]");
    const cards = page.locator("[data-board-card]");
    const card = page.locator(`[data-board-card="${parent.id}"]`);
    const match = card.locator(`[data-board-open="${child.id}"]`);
    await expect(match).toHaveText(child.title);
    await expect(cards).toHaveCount(2);
    await expect(card.locator(`[data-board-open="${other.id}"]`)).toHaveCount(0);
    await expect(page.locator("[data-filter-chip=dueBucket]")).toBeVisible();
    await expect(page.locator("[data-board-card][draggable=true], [data-board-move-up], [data-board-move-section]")).toHaveCount(0);
    await match.press("Enter");
    await expect(page.locator("[data-task-pane-title]")).toHaveValue(child.title);
    await page.click("[data-task-pane-close]");
    await expect(match).toBeFocused();
    await page.reload();
    await expect(match).toBeVisible();
    await page.click("[data-board-tool=filter]");
    await page.click("[data-filter-add]");
    await page.click("[data-filter-choice=includeSubtasks]");
    await page.uncheck("[data-task-filter=includeSubtasks]");
    await expect(match).toBeVisible();
    await page.click("[data-list-apply]");
    await expect(cards).toHaveCount(1);
    await expect(cards).toHaveAttribute("data-board-card", due.id);
    await expect(page).toHaveURL(/includeSubtasks=false/);
    await page.click("[data-filter-chip=includeSubtasks]");
    await expect(match).toBeVisible();
    await page.click("[data-add-view-tab]");
    await page.fill("[data-view-tab-name-input]", "Weekly review");
    await page.selectOption("[data-view-tab-kind-select]", "board");
    await page.check("[data-view-tab-save-filters]");
    await page.click("[data-view-tab-submit]");
    await expect(page.locator("[data-custom-view-tab]")).toHaveText("Weekly review");
    await page.click("[data-task-filter-reset]");
    await expect(cards).toHaveCount(3);
    await expect(page).not.toHaveURL(/dueBucket=|viewTab=/);
    await expect(card).toHaveAttribute("draggable", "true");
    await page.click("[data-custom-view-tab]");
    await expect(match).toBeVisible();
    await expect(page).toHaveURL(/viewTab=/);
    await page.reload();
    await expect(match).toBeVisible();

    // Leaving a saved board must not enable reordering until all siblings arrive.
    const unfilteredUrl = `${server.baseURL}/api/v1/projects/${project.id}/tasks`;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(unfilteredUrl, async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    try {
      const loading = page.waitForRequest(unfilteredUrl);
      await page.click("[data-builtin-view-tab=board]");
      await loading;
      await expect(page.locator("[data-board-card][draggable=true], [data-board-move-up]")).toHaveCount(0);
    } finally {
      release();
    }
    await expect(cards).toHaveCount(3);
    await expect(card).toHaveAttribute("draggable", "true");
    await page.click("[data-custom-view-tab]");
    await expect(match).toBeVisible();
    await page.click("[data-nav-view=list]");
    await expect(page.locator(`[data-task-row="${due.id}"]`)).toBeVisible();
    await expect(page).toHaveURL(/dueBucket=this_week/);
    await expect(page.locator(`[data-task-row="${hidden.id}"]`)).toHaveCount(0);
    expect((await getTask(server, jar, hidden.id)).task?.sortOrder).toBe(hidden.sortOrder);
  } finally {
    await server.close();
  }
});

test("Japanese board keeps the add action on one line and copies IDs without opening a pane", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "ボード", "board-ja");
    const project = await createProject(server, jar, ws.id, "開発");
    const task = await createTask(server, jar, project.id, { title: "設計を確認" });
    await login(page, server.baseURL);
    await page.click("[data-nav-view=settings]");
    await page.click('[data-settings-category="profile"]');
    await page.click("[data-locale-toggle]");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await page.setViewportSize({ width: 390, height: 840 });
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=board`);
    const add = page.locator("[data-board-quick-add] button[type=submit]").first();
    await expect(add).toHaveText("追加");
    // The initial task refresh can detach the button before the range is measured.
    await expect.poll(() => add.evaluate(button => {
      const range = document.createRange();
      range.selectNodeContents(button);
      return range.getClientRects().length;
    })).toBe(1);
    const card = page.locator(`[data-board-card="${task.id}"]`);
    await expect(card).toBeVisible();
    expect(await card.innerText()).not.toContain(task.id);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { document.body.dataset.copiedId = text; },
      } });
    });
    await card.locator("[data-board-card-menu]").click();
    await card.locator('[data-copy-kind="id"]').click();
    await expect(page.locator("body")).toHaveAttribute("data-copied-id", task.id);
    await expect(page.locator("[data-task-pane]")).toHaveCount(0);
    await page.click("[data-board-tool=filter]");
    await page.click("[data-quick-filter=incomplete]");
    await expect(page.locator("[data-filter-chip=completion]")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await server.close();
  }
});
