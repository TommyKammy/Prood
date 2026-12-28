import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { ProjectDto, CustomFieldDefinitionResponse, TaskResponse } from "@prood/contracts";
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
let workspaceId = "";
let project: ProjectDto;
let adminContext: BrowserContext;
let adminPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr38Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr38Csp?: (m: string) => void }
      ).__proodPr38Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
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
  const context = await browser.newContext({
    baseURL: server.baseURL,
  });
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
    "Stage5B PR38 WS",
    `s5b-38-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Custom Fields Project",
    "workspace",
  );
  await createTask(server, adminJar, project.id, {
    title: "Alpha Custom Task",
  });
  await createTask(server, adminJar, project.id, {
    title: "Beta Unset Task",
  });

  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
});

test("create custom field in Settings, edit value in Task Pane, filter & persist across reload", async () => {
  cspViolations.length = 0;
  pageErrors.length = 0;
  consoleErrors.length = 0;

  await adminPage.goto(`/?workspace=${workspaceId}&project=${project.id}&view=settings`);
  await adminPage.locator('[data-settings-category="fields"]').click();
  await adminPage.locator("[data-settings-custom-fields]").waitFor();
  await adminPage.locator("[data-cf-empty]").waitFor();

  await adminPage.fill("[data-cf-name]", "Priority Tier");
  await adminPage.locator('[data-settings-category="general"]').click();
  await adminPage.locator('[data-settings-category="fields"]').click();
  await expect(adminPage.locator("[data-cf-name]")).toHaveValue("Priority Tier");
  await adminPage.selectOption("[data-cf-type]", "single_select");
  await adminPage.fill("[data-cf-options]", "P0, P1, P2");
  await adminPage.click("[data-cf-create-btn]");

  const defRow = adminPage.locator("[data-cf-def-row]").first();
  await defRow.waitFor();
  await expect(defRow).toContainText("Priority Tier");
  const fieldId = await defRow.getAttribute("data-cf-def-row");
  expect(fieldId).toMatch(/^cfd_/);

  await adminPage.click('[data-nav-view="list"]');
  await adminPage.locator('[data-list-toolbar]').waitFor();

  await adminPage.locator("[data-task-row]", { hasText: "Alpha Custom Task" }).locator("[data-list-open-task]").click();
  await adminPage.locator("[data-pane-group=fields] > summary").click();
  await adminPage.locator("[data-task-pane-custom-fields]").waitFor();

  const cfInput = adminPage.locator(`[data-task-cf-input="${fieldId}"]`);
  await cfInput.waitFor();
  const options = await cfInput.locator("option").allTextContents();
  expect(options).toContain("P0");
  await cfInput.selectOption({ label: "P0" });
  await adminPage.click("[data-task-cf-save]");
  await adminPage.getByText("Custom fields saved.").waitFor();
  await adminPage.locator("[data-task-pane-close]").click();

  await expect(adminPage.locator("[data-task-cf-badge]")).toHaveCount(0);
  await adminPage.click("[data-cf-columns]");
  await adminPage.click(`[data-cf-show-now="${fieldId}"]`);
  await expect(adminPage.locator("[data-task-row]", { hasText: "Alpha Custom Task" })
    .locator("[data-cf-cell]")).toContainText("P0");

  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.click("[data-filter-add]");
  await adminPage.click('[data-filter-choice="cf"]');
  await adminPage.selectOption("[data-filter-cf-field]", fieldId!);
  await adminPage.selectOption("[data-filter-cf-value]", { label: "P0" });
  await adminPage.click('[data-list-apply]');

  await expect(adminPage.locator("[data-task-row]")).toHaveCount(1);
  await expect(adminPage.locator("[data-task-row]").first()).toContainText(
    "Alpha Custom Task",
  );

  await adminPage.reload();
  await adminPage.click('[data-list-tool="filter"]');
  await adminPage.locator("[data-filter-chips]").waitFor();
  await expect(adminPage.locator("[data-task-row]")).toHaveCount(1);
  await expect(adminPage.locator("[data-task-row]").first()).toContainText(
    "Alpha Custom Task",
  );
  await expect(adminPage.locator(`[data-cf-cell="${fieldId}"]`)).toContainText("P0");
  await expect(adminPage.locator("[data-task-cf-badge]")).toHaveCount(0);

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("Phase 18 list creates, edits and retires options, persists seven columns and protects concurrent drafts", async () => {
  const page = await adminContext.newPage();
  await trackPage(page);
  const target = await createProject(server, adminJar, workspaceId, "Field columns", "workspace");
  const task = await createTask(server, adminJar, target.id, { title: "Release review" });
  const url = `/?workspace=${workspaceId}&project=${target.id}&view=list`;
  await page.goto(url);
  await page.click("[data-cf-columns]");
  await page.fill("[data-cf-name]", "Impact");
  await page.selectOption("[data-cf-type]", "single_select");
  await page.fill('[data-cf-option="0"]', "High");
  await page.selectOption("select[data-cf-color]", "red");
  await page.click("[data-cf-add-option]");
  await page.fill('[data-cf-option="1"]', "Low");
  await page.click("[data-cf-create-btn]");
  const headers = page.locator("[data-cf-header]");
  await expect(headers).toContainText("Impact");
  const impact = (await headers.getAttribute("data-cf-header"))!;
  const cell = (id: string) => page.locator(`[data-cf-cell="${id}"]`);
  const open = async (id: string) => {
    await cell(id).locator("[data-cf-value]").click();
    return cell(id).locator("[data-cf-input]");
  };
  const saved = (id: string) => cell(id).locator('[data-cf-value][aria-busy="false"]');
  await (await open(impact)).selectOption({ label: "High" });
  await expect(saved(impact)).toContainText("High");
  await page.reload();
  await expect(cell(impact).locator('[data-cf-color="red"]')).toHaveText("High");
  await expect(page.locator("[data-task-cf-badge]")).toHaveCount(0);
  await headers.locator("button").click();
  await page.click('[data-cf-action="edit"]');
  await expect(page.locator("[data-cf-type]")).toBeDisabled();
  await page.fill('[data-cf-option="0"]', "Critical");
  await page.locator(".prood-cf-option").first().locator("button").last().click();
  await page.click("[data-cf-update-btn]");
  await expect(saved(impact)).toContainText("Critical");

  const add = async (fieldType: string) => {
    const result = await api<CustomFieldDefinitionResponse>(server.baseURL,
      `/api/v1/projects/${target.id}/custom-fields`, {
        method: "POST", jar: adminJar, json: { name: "Test " + fieldType, fieldType,
          ...(fieldType === "multi_select" ? { options: [{ label: "A" }, { label: "B" }] } : {}) },
      });
    expect(result.status).toBe(201);
    return result.data.field.id;
  };
  const text = await add("text");
  const number = await add("number");
  const date = await add("date");
  const flag = await add("boolean");
  const user = await add("user");
  const multi = await add("multi_select");
  await page.reload();
  await page.click("[data-list-columns-toggle]");
  await page.click("[data-cf-manage-columns]");
  for (const id of [text, number, date, flag, user, multi]) {
    await page.locator(`[data-cf-show="${id}"]`).check();
  }
  await page.locator(`[data-cf-width="${text}"]`).fill("234");
  await page.locator('[data-cf-move="-1"]').nth(1).click();
  await page.click("[data-cf-apply]");
  await expect(headers).toHaveCount(7);
  await expect(headers.first()).toHaveAttribute("data-cf-header", text);
  await expect(headers.first()).toHaveCSS("width", "234px");
  // Keep the old row mounted until three saves complete. An editor opened
  // after a previous PUT must not use the old task version from the DOM.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const listUrl = `**/projects/${target.id}/tasks*`;
  await page.route(listUrl, async route => {
    if (route.request().method() === "GET") await gate;
    await route.continue();
  });
  try {
    const input = await open(number);
    await input.fill("0");
    await input.press("Tab");
    const next = cell(date).locator("[data-cf-input]");
    await expect(next).toBeFocused();
    await next.fill("2026-12-15");
    await next.press("Enter");
    await expect(saved(number)).toContainText("0");
    await expect(saved(date)).toContainText("2026-12-15");
    await (await open(flag)).selectOption("false");
    await expect(saved(flag)).toContainText("No");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  const picker = await open(user);
  await expect(picker.locator("option").nth(1)).toBeAttached();
  const name = await picker.locator("option").nth(1).innerText();
  await picker.selectOption({ index: 1 });
  await expect(saved(user)).toContainText(name);
  const save = await open(multi);
  await cell(multi).locator("input").first().check();
  await cell(multi).locator("input").last().check();
  await save.click();
  await expect(saved(multi).locator("[data-cf-color]")).toHaveCount(2);
  await page.reload();
  await expect(saved(flag)).toContainText("No");
  await expect(saved(number)).toContainText("0");
  await expect(saved(date)).toContainText("2026-12-15");
  await expect(saved(user)).toContainText(name);
  await expect(saved(multi)).toContainText("B");
  await saved(text).press("Enter");
  const local = cell(text).locator("[data-cf-input]");
  await local.fill("取消");
  await local.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(local).toHaveValue("取消");
  await local.press("Escape");
  await expect(saved(text)).toContainText("—");
  await (await open(text)).fill("手元の案");
  const taskPath = `/api/v1/tasks/${task.id}`;
  const remote = await api(server.baseURL, taskPath + "/custom-fields", {
    jar: adminJar, method: "PUT", json: { expectedTaskVersion: (await api<{task: {version: number}}>(server.baseURL, taskPath, { jar: adminJar })).data.task.version, values: { [text]: "Other tab" } },
  });
  expect(remote.status).toBe(200);
  await local.press("Enter");
  // Force the table to be replaced while the server returns the competing
  // value. Resolving against the old cell must not lose the review.
  let resumeReview!: () => void;
  const reviewing = new Promise<void>(resolve => { resumeReview = resolve; });
  await page.route("**" + taskPath, async route => {
    await reviewing;
    await route.continue();
  });
  try {
    const review = cell(text).locator("[data-cf-review]");
    const requested = page.waitForRequest(req => req.url().endsWith(taskPath) && req.method() === "GET");
    await review.click();
    await requested;
    const oldCell = await cell(text).elementHandle();
    await page.click("[data-cf-columns]");
    await page.click("[data-cf-apply]");
    await expect.poll(() => oldCell!.evaluate(node => node.isConnected)).toBe(false);
    await expect(review).toBeDisabled();
  } finally {
    resumeReview();
    await page.unrouteAll({ behavior: "wait" });
  }
  await expect(local).toHaveValue("手元の案");
  await expect(cell(text)).toContainText("Other tab");
  await cell(text).locator("[data-cf-retry]").click();
  await expect(saved(text)).toContainText("手元の案");
  await page.reload();
  await expect(saved(text)).toContainText("手元の案");
  await page.click("[data-cf-columns]");
  await page.locator(`[data-cf-show="${text}"]`).uncheck();
  await page.click("[data-cf-apply]");
  await page.reload();
  await expect(headers).toHaveCount(6);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(cell(date)).toBeInViewport();
  await expect(cell(date)).toHaveCSS("grid-column-start", "1");
  await expect(page.locator("[data-list-open-task]").first()).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator("[data-list-open-task]").first().click();
  await page.locator("[data-pane-group=fields] > summary").click();
  await expect(page.locator(`[data-task-cf-input="${text}"]`)).toHaveValue("手元の案");
  await page.selectOption("[data-task-pane-move-project]", project.id);
  await page.click("[data-task-pane-move-submit]");
  await expect(page.locator("[data-cf-confirm-move]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-cf-confirm-move]")).toHaveCount(0);
  const retained = await api<TaskResponse>(server.baseURL, taskPath, { jar: adminJar });
  expect(retained.data.task.customFields?.[text]).toBe("手元の案");
  expect(retained.data.task.customFields?.[flag]).toBe(false);
  expect(retained.data.task.customFields?.[number]).toBe(0);
  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  await page.close();
});

test("Phase 18 shares columns only explicitly and restores a hidden field after soft deletion", async () => {
  const page = await adminContext.newPage();
  const target = await createProject(server, adminJar, workspaceId, "Shared columns", "workspace");
  const field = (await api<CustomFieldDefinitionResponse>(server.baseURL,
    `/api/v1/projects/${target.id}/custom-fields`, {
      method: "POST", jar: adminJar, json: { name: "Client", fieldType: "text" },
    })).data.field;
  await createTask(server, adminJar, target.id, { title: "Launch", customFields: { [field.id]: "West" } });
  const url = `/?workspace=${workspaceId}&project=${target.id}&view=list`;
  await page.goto(url);
  await page.click("[data-add-view-tab]");
  await page.fill("[data-view-tab-name-input]", "Shared");
  await page.selectOption("[data-view-tab-kind-select]", "list");
  await page.click("[data-view-tab-submit]");
  await expect(page.locator("[data-custom-view-tab]")).toHaveText("Shared");
  await page.click("[data-custom-view-tab]");
  await expect(page).toHaveURL(/viewTab=/);
  const tabUrl = page.url();
  await page.click("[data-cf-columns]");
  await page.locator("[data-cf-show]").check();
  const changed = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("/views/"));
  page.once("dialog", dialog => dialog.accept());
  await page.click("[data-cf-share]");
  expect((await changed).ok()).toBe(true);
  const value = page.locator("[data-cf-value]");
  await page.reload();
  await expect(value).toContainText("West");
  await page.click("[data-cf-columns]");
  await page.locator("[data-cf-show]").uncheck();
  await page.click("[data-cf-apply]");
  await expect(value).toHaveCount(0);
  await page.reload();
  await page.click("[data-cf-columns]");
  await expect(page.locator("[data-cf-show]")).not.toBeChecked();
  await page.click("[data-cf-reset]");
  await expect(value).toContainText("West");
  await page.goto(url);
  await expect(page.locator("[data-task-row]")).toContainText("Launch");
  await expect(page.locator("[data-task-row]")).not.toContainText("West");
  await expect(page.locator("[data-task-cf-badge]")).toHaveCount(0);
  await expect(value).toHaveCount(0);
  await page.goto(`/?workspace=${workspaceId}&project=${target.id}&view=settings`);
  await page.click('[data-settings-category="fields"]');
  await page.click("[data-cf-delete]");
  await expect(page.locator("[data-cf-confirm-delete]")).toBeVisible();
  await expect(page.locator("[data-cf-review=shared]")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.click("[data-cf-delete]");
  await page.click("[data-cf-confirm-delete]");
  await expect(page.locator("[data-cf-restore]")).toBeVisible();
  await page.click("[data-cf-field-undo]");
  await expect(page.locator("[data-cf-def-row]")).toContainText("Client");
  await page.click("[data-cf-delete]");
  await page.click("[data-cf-confirm-delete]");
  await page.click("[data-cf-restore]");
  await expect(page.locator("[data-cf-def-row]")).toContainText("Client");
  await page.goto(tabUrl);
  await expect(value).toContainText("West");
  await page.close();
});

test("Phase 18.1 price column hides cleanly, resizes, sorts, clears with Undo and previews project-wide deletion", async () => {
  const page = await adminContext.newPage();
  await trackPage(page);
  const target = await createProject(server, adminJar, workspaceId, "Price columns", "workspace");
  const locale = await api(server.baseURL, "/api/v1/me/preferences", {
    jar: adminJar, method: "PATCH", json: {
        expectedUpdatedAt: (await api<{preferences: {updatedAt: string | null}}>(
          server.baseURL, "/api/v1/me/preferences", { jar: adminJar },
        )).data.preferences.updatedAt,
        locale: "ja",
      },
  });
  expect(locale.status).toBe(200);
  const add = async (name: string) => {
    const result = await api<CustomFieldDefinitionResponse>(server.baseURL,
      `/api/v1/projects/${target.id}/custom-fields`, {
        method: "POST", jar: adminJar, json: { name, fieldType: "number" },
      });
    expect(result.status).toBe(201);
    return result.data.field.id;
  };
  const price = await add("価格");
  const amount = await add("数量");
  const original = await createTask(server, adminJar, target.id, {
    title: "連続入力 1", customFields: { [price]: 1200, [amount]: 3 },
  });
  await createTask(server, adminJar, target.id, { title: "未入力" });
  const zero = await createTask(server, adminJar, target.id, {
    title: "無料", customFields: { [price]: 0 },
  });
  await createTask(server, adminJar, target.id, { title: "小額", customFields: { [price]: 90 } });
  const url = `/?workspace=${workspaceId}&project=${target.id}&view=list`;
  const row = page.locator(`[data-task-row="${original.id}"]`);
  const header = page.locator(`[data-cf-header="${price}"]`);
  const toggle = page.locator(`[data-cf-menu-toggle="${price}"]`);
  const value = row.locator(`[data-cf-value="${original.id}:${price}"]`);
  const menu = async (action: string) => {
    await toggle.click();
    await page.locator(`[data-cf-action="${action}"]`).click();
  };
  const show = async () => {
    await page.click("[data-cf-columns]");
    await page.click(`[data-cf-show-now="${price}"]`);
    await expect(value).toContainText("1200");
  };
  await page.goto(url);
  await show();
  await page.click("[data-cf-columns]");
  await expect(page.locator("[data-cf-reset]")).toHaveText("標準の表示に戻す");
  await page.click("[data-cf-reset]");
  await page.reload();
  await expect(row).toBeVisible();
  await expect(header).toHaveCount(0);
  await expect(row).not.toContainText("1200");
  await expect(row).not.toContainText("価格");
  await show();
  await menu("hide");
  await expect(row).not.toContainText("1200");
  await page.click("[data-list-columns-toggle]");
  await page.click(`[data-cf-toggle="${price}"]`);
  await expect(value).toContainText("1200");
  await page.click("[data-cf-columns]");
  await page.click(`[data-cf-show-now="${amount}"]`);
  await menu("right");
  await expect(page.locator("[data-cf-header]").last()).toHaveAttribute("data-cf-header", price);
  await menu("left");
  await expect(page.locator("[data-cf-header]").first()).toHaveAttribute("data-cf-header", price);

  const grip = page.locator(`[data-cf-resize="${price}"]`);
  await grip.scrollIntoViewIfNeeded();
  const box = (await grip.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 74, y, { steps: 6 });
  await page.mouse.up();
  await expect(grip).toHaveAttribute("aria-valuenow", "222");
  await page.reload();
  await expect(header).toHaveCSS("width", "222px");
  await grip.dblclick();
  await expect(grip).toHaveAttribute("aria-valuenow", "96");
  await grip.press("ArrowRight");
  await expect(grip).toHaveAttribute("aria-valuenow", "104");
  await toggle.click();
  await expect(page.locator("[data-cf-menu]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  await menu("asc");
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  const titles = page.locator("[data-task-row] [data-inline-edit-title]");
  await expect(titles).toHaveText(["無料", "小額", "連続入力 1", "未入力"]);
  await menu("desc");
  await expect(titles).toHaveText(["連続入力 1", "小額", "無料", "未入力"]);
  await menu("unsort");

  await value.press("Delete");
  await expect(page.locator("[data-cf-undo]")).toBeVisible();
  await expect(value).toContainText("—");
  await page.click("[data-cf-undo]");
  await expect(value).toContainText("1200");
  await page.reload();
  await expect(value).toContainText("1200");
  const free = page.locator(`[data-cf-value="${zero.id}:${price}"]`);
  await free.press("Backspace");
  await expect(page.locator("[data-cf-undo]")).toBeVisible();
  await free.press("Control+z");
  await expect(free).toContainText("0");

  // A remote change after clearing must never be overwritten by Undo.
  const quantity = page.locator(`[data-cf-value="${original.id}:${amount}"]`);
  await quantity.press("Delete");
  await expect(page.locator("[data-cf-undo]")).toBeVisible();
  const external = await api(server.baseURL, `/api/v1/tasks/${original.id}/custom-fields`, {
    method: "PUT", jar: adminJar, json: { expectedTaskVersion: (await api<{task: {version: number}}>(server.baseURL, `/api/v1/tasks/${original.id}`, { jar: adminJar })).data.task.version, values: { [amount]: 8 } },
  });
  expect(external.status).toBe(200);
  await page.click("[data-cf-undo]");
  await expect(page.locator("[data-cf-toast]")).toContainText("別の更新がありました");
  await expect(quantity).toContainText("8");

  await menu("filter");
  await expect(page.locator("[data-filter-cf-field]")).toHaveValue(price);
  await page.fill("[data-filter-cf-value]", "1200");
  await page.click("[data-list-apply]");
  await expect(titles).toHaveText(["連続入力 1"]);
  const filteredUrl = page.url();
  await menu("delete");
  await expect(page.locator("[data-cf-impact]")).toContainText("3件");
  await expect(page.locator("[data-cf-confirm-delete]")).toBeEnabled();
  await page.click("[data-cf-hide-instead]");
  await expect(row).not.toContainText("1200");
  await show();
  await menu("delete");
  await page.click("[data-cf-confirm-delete]");
  await expect(titles).toHaveCount(4);
  await page.goto(filteredUrl);
  await expect(titles).toHaveCount(4);
  await expect(header).toHaveCount(0);
  await page.click("[data-cf-columns]");
  await page.click("[data-cf-removed]");
  await page.click(`[data-cf-restore="${price}"]`);
  await expect(value).toContainText("1200");
  await page.goto(url);
  await expect(value).toContainText("1200");
  await expect(page.locator("[data-task-cf-badge]")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  expect(cspViolations).toEqual([]);
  await page.close();
});

test("Phase 18.2 detaches from the hidden row and restores values from the same dialog", async () => {
  const page = await adminContext.newPage();
  await trackPage(page);
  expect((await api(server.baseURL, "/api/v1/me/preferences", {
    jar: adminJar, method: "PATCH", json: {
        expectedUpdatedAt: (await api<{preferences: {updatedAt: string | null}}>(
          server.baseURL, "/api/v1/me/preferences", { jar: adminJar },
        )).data.preferences.updatedAt,
        locale: "ja",
      },
  })).status).toBe(200);
  const target = await createProject(server, adminJar, workspaceId, "Field management", "workspace");
  const fields = `/api/v1/projects/${target.id}/custom-fields`;
  const price = (await api<CustomFieldDefinitionResponse>(server.baseURL, fields, {
    method: "POST", jar: adminJar, json: { name: "価格", fieldType: "number" },
  })).data.field;
  const task = await createTask(server, adminJar, target.id, {
    title: "連続入力 1", customFields: { [price.id]: 1200 },
  });
  const required = (await api<CustomFieldDefinitionResponse>(server.baseURL, fields, {
    method: "POST", jar: adminJar, json: { name: "受付番号", fieldType: "text", required: true },
  })).data.field;
  await page.goto(`/?workspace=${workspaceId}&project=${target.id}&view=list`);
  const columns = page.locator("[data-cf-columns]");
  const more = page.locator(`[data-cf-more="${price.id}"]`);
  const value = page.locator(`[data-cf-value="${task.id}:${price.id}"]`);
  const detach = page.locator("[data-cf-action=delete]");
  await columns.click();
  await page.click(`[data-cf-more="${required.id}"]`);
  await detach.click();
  await expect(page.locator("[data-cf-blocker=required]")).toBeVisible();
  await expect(page.locator("[data-cf-confirm-delete]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await columns.click();
  await more.click();
  await expect(page.locator("[data-cf-action=show]")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await more.click();
  await page.click("[data-cf-action=show]");
  await expect(value).toContainText("1200");
  await columns.click();
  await more.click();
  await page.click("[data-cf-action=hide]");
  await expect(value).toHaveCount(0);
  await columns.click();
  await more.click();
  await detach.click();
  await expect(page.locator("[data-cf-review=personal]")).toBeVisible();
  await expect(page.locator("[data-cf-hide-instead]")).toHaveCount(0);
  await page.click("[data-cf-confirm-delete]");
  await expect(page.locator("[data-cf-field-undo]")).toBeVisible();
  await page.reload();
  await expect(page.locator("[data-task-row]")).not.toContainText("1200");
  await columns.click();
  await expect(more).toHaveCount(0);
  await page.click("[data-cf-removed]");
  await page.locator(`[data-cf-restore="${price.id}"]`).click();
  await expect(value).toContainText("1200");
  await page.reload();
  await expect(value).toContainText("1200");
  await expect(page.locator("[data-task-cf-badge]")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("[data-list-columns-toggle]");
  await page.click("[data-cf-manage-columns]");
  await more.click();
  await expect(detach).toBeInViewport();
  expect(await page.locator("dialog[open]").evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
  expect(pageErrors).toEqual([]);
  expect(cspViolations).toEqual([]);
  await page.close();
});

test("Phase 18.2 add Undo rechecks usage and detach Undo restores the original column", async () => {
  const page = await adminContext.newPage();
  await trackPage(page);
  const target = await createProject(server, adminJar, workspaceId, "Undo fields", "workspace");
  const task = await createTask(server, adminJar, target.id, { title: "Sample" });
  await page.goto(`/?workspace=${workspaceId}&project=${target.id}&view=list`);
  await page.click("[data-cf-columns]");
  await page.fill("[data-cf-name]", "Trial");
  await page.click("[data-cf-create-btn]");
  const column = page.locator("[data-cf-header]");
  await expect(column).toContainText("Trial");
  const id = (await column.getAttribute("data-cf-header"))!;
  const undo = page.locator(`[data-cf-field-undo="${id}"]`);
  await undo.click();
  await expect(column).toHaveCount(0);
  await expect(page.locator("[data-cf-confirm-delete]")).toHaveCount(0);
  await undo.click();
  await expect(column).toHaveAttribute("data-cf-header", id);
  await page.click("[data-cf-columns]");
  await page.click("[data-cf-new]");
  await page.fill("[data-cf-name]", "Second");
  await page.click("[data-cf-create-btn]");
  await expect(column).toHaveCount(2);
  const second = (await column.last().getAttribute("data-cf-header"))!;
  const write = async (text: string) => api(server.baseURL, `/api/v1/tasks/${task.id}/custom-fields`, {
    method: "PUT", jar: adminJar, json: { expectedTaskVersion: (await api<{task: {version: number}}>(server.baseURL, `/api/v1/tasks/${task.id}`, { jar: adminJar })).data.task.version, values: { [second]: text } },
  });
  expect((await write("New value")).status).toBe(200);
  await page.locator(`[data-cf-field-undo="${second}"]`).click();
  await expect(page.locator("[data-cf-confirm-delete]")).toBeVisible();
  expect((await write("Changed")).status).toBe(200);
  await page.click("[data-cf-confirm-delete]");
  await expect(page.locator("dialog [role=alert]")).not.toBeEmpty();
  await page.reload();
  await expect(page.locator(`[data-cf-value="${task.id}:${second}"]`)).toContainText("Changed");
  expect(pageErrors).toEqual([]);
  await page.close();
});

test("Phase 18.2.1 recovers duplicated preferences, restores once across tabs and keeps manager edits", async () => {
  const page = await adminContext.newPage();
  const project = await createProject(server, adminJar, workspaceId, "Concurrent manager", "workspace");
  await createTask(server, adminJar, project.id, { title: "Sample" });
  const root = `/api/v1/projects/${project.id}/custom-fields`;
  const add = async (name: string) => (await api<CustomFieldDefinitionResponse>(server.baseURL, root,
    { jar: adminJar, method: "POST", json: { name, fieldType: "number" } })).data.field;
  const price = await add("Price"), qty = await add("Qty");
  const columns = page.locator("[data-cf-columns]");
  const headers = page.locator("[data-cf-header]");
  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await columns.click();
  await page.locator(`[data-cf-show="${price.id}"]`).check();
  await page.locator(`[data-cf-show="${qty.id}"]`).check();
  await page.fill(`[data-cf-width="${price.id}"]`, "207");
  await page.click("[data-cf-apply]");
  await expect(headers).toHaveCount(2);
  // Simulate preferences written by a previous build.
  await page.evaluate(id => {
    const key = Object.keys(localStorage).find(k => k.startsWith("prood:field-columns:") && k.includes(id))!;
    const current = JSON.parse(localStorage.getItem(key)!);
    const stored = current.customColumns.map(({ id, width }: { id: string; width: number }) => ({ id, width }));
    localStorage.setItem(key, JSON.stringify([...stored, stored[0]]));
  }, project.id);
  await page.reload();
  await expect(headers).toHaveCount(2);
  await columns.click();
  // Detach elsewhere while the old dialog still has the column.
  expect((await api(server.baseURL, root + "/" + price.id + "?expectedVersion=1",
    { method: "DELETE", jar: adminJar })).status).toBe(200);
  await page.click("[data-cf-removed]");
  await page.click(`[data-cf-restore="${price.id}"]`);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.reload();
  await expect(headers).toHaveCount(2);
  await expect(headers.first()).toHaveCSS("width", "207px");
  await columns.click();
  const showQty = page.locator(`[data-cf-show="${qty.id}"]`);
  await showQty.uncheck();
  await page.click(`[data-cf-more="${price.id}"]`);
  await page.click("[data-cf-action=delete]");
  await expect(page.locator("dialog [data-cf-field-undo]")).toBeVisible();
  await expect(showQty).not.toBeChecked();
  await page.click("[data-cf-apply]");
  await expect(headers).toHaveCount(0);
  await page.click("[data-cf-field-undo]");
  await expect(headers).toHaveCount(1);
  await page.reload();
  await expect(headers).toHaveCount(1);
  await expect(headers.first()).toHaveCSS("width", "207px");
  await columns.click();
  await expect(showQty).not.toBeChecked();
  await page.close();
});

test("Phase 18.2.1 protects unfinished multi-selects, in-flight saves and conflicts", async () => {
  const page = await adminContext.newPage();
  const project = await createProject(server, adminJar, workspaceId, "Field drafts", "workspace");
  const task = await createTask(server, adminJar, project.id, { title: "Draft" });
  const field = (await api<CustomFieldDefinitionResponse>(server.baseURL,
    `/api/v1/projects/${project.id}/custom-fields`, { method: "POST", jar: adminJar,
      json: { name: "Tags", fieldType: "multi_select", options: [{ label: "Keep" }, { label: "Other" }] },
    })).data.field;
  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await page.click("[data-cf-columns]");
  await page.click("[data-cf-show-now]");
  const fieldInput = page.locator("[data-cf-check]").first();
  const remove = async () => {
    await page.click("[data-cf-menu-toggle]");
    await page.click("[data-cf-action=delete]");
  };
  await page.click("[data-cf-value]");
  await fieldInput.check();
  await remove();
  await expect(page.locator("[data-cf-save-first]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(fieldInput).toBeChecked();
  await remove();
  await page.click("[data-cf-save-first]");
  await page.click("[data-cf-confirm-delete]");
  await expect(page.locator("[data-cf-header]")).toHaveCount(0);
  await page.click("[data-cf-field-undo]");
  await expect(page.locator("[data-cf-value]")).toContainText("Keep");

  // Discard only on successful removal. Cancelling the impact review retains the edit.
  await page.click("[data-cf-value]");
  await fieldInput.uncheck();
  await remove();
  await page.click("[data-cf-discard-first]");
  await expect(page.locator("[data-cf-confirm-delete]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(fieldInput).not.toBeChecked();
  await remove();
  await page.click("[data-cf-discard-first]");
  await page.click("[data-cf-confirm-delete]");
  await expect(page.locator("[data-cf-header]")).toHaveCount(0);
  await page.click("[data-cf-field-undo]");
  await expect(page.locator("[data-cf-value]")).toContainText("Keep");

  const path = `/api/v1/tasks/${task.id}/custom-fields`;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**" + path, async route => {
    if (route.request().method() === "PUT") await gate;
    await route.continue();
  });
  try {
    await page.click("[data-cf-value]");
    await fieldInput.uncheck();
    const sending = page.waitForRequest(req => req.method() === "PUT" && req.url().endsWith(path));
    await page.click("[data-cf-input]");
    await sending;
    await remove();
    await expect(page.locator("dialog [role=alert]")).not.toBeEmpty();
    await expect(page.locator("[data-cf-confirm-delete]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect((await api(server.baseURL, path, { method: "PUT", jar: adminJar,
      json: { expectedTaskVersion: (await api<{task: {version: number}}>(server.baseURL, path.slice(0, -"/custom-fields".length), { jar: adminJar })).data.task.version, values: { [field.id]: [field.options[1]!.id] } } })).status).toBe(200);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  await expect(page.locator("[data-cf-review]")).toBeVisible();
  await remove();
  await expect(page.locator("dialog [role=alert]")).not.toBeEmpty();
  await expect(page.locator("[data-cf-confirm-delete]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(fieldInput).not.toBeChecked();
  await page.close();
});

test("Phase 18.2.1 undo of a required field and explicit consent for linked filters", async () => {
  const page = await adminContext.newPage();
  const project = await createProject(server, adminJar, workspaceId, "Dependencies", "workspace");
  await createTask(server, adminJar, project.id, { title: "Example" });
  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await page.click("[data-cf-columns]");
  await page.fill("[data-cf-name]", "Mandatory");
  await page.check("[data-cf-required]");
  await page.click("[data-cf-create-btn]");
  await expect(page.locator("[data-cf-header]")).toHaveCount(1);
  await page.click("[data-cf-field-undo]");
  await expect(page.locator("[data-cf-header]")).toHaveCount(0);
  const base = `/api/v1/projects/${project.id}`;
  const field = (await api<CustomFieldDefinitionResponse>(server.baseURL, base + "/custom-fields", {
    method: "POST", jar: adminJar, json: { name: "Price", fieldType: "number" },
  })).data.field;
  for (const name of ["Budget", "Costs"]) {
    expect((await api(server.baseURL, base + "/views", { method: "POST", jar: adminJar,
      json: { name, viewKind: "list", filters: { cf: [field.id + ":__empty__"] } },
    })).status).toBe(201);
  }
  await page.reload();
  await page.click("[data-cf-columns]");
  await page.click(`[data-cf-more="${field.id}"]`);
  await page.click("[data-cf-action=delete]");
  await expect(page.locator("[data-cf-view]")).toHaveCount(2);
  expect((await page.locator("[data-cf-view]").allTextContents()).sort()).toEqual(["Budget", "Costs"]);
  const confirm = page.locator("[data-cf-confirm-delete]");
  await expect(confirm).toBeDisabled();
  await page.check("[data-cf-clear-filters]");
  const refreshed = page.waitForResponse(res => res.url().endsWith(base + "/views") && res.ok());
  await confirm.click();
  await refreshed;
  await expect(page.locator(`[data-cf-field-undo="${field.id}"]`)).toBeVisible();
  const tabs = await api<{ tabs: { filters: { cf?: string[] } }[] }>(server.baseURL, base + "/views", { jar: adminJar });
  expect(tabs.data.tabs.map(tab => tab.filters.cf ?? [])).toEqual([[], []]);
  await page.close();
});

async function columnFixture(page: Page) {
  const target = await createProject(server, adminJar, workspaceId, "Column layouts", "workspace");
  const base = "/api/v1/projects/" + target.id;
  const field = (await api<CustomFieldDefinitionResponse>(server.baseURL, base + "/custom-fields", {
    method: "POST", jar: adminJar, json: { name: "Price", fieldType: "number" },
  })).data.field;
  await createTask(server, adminJar, target.id, { title: "Quotation", customFields: { [field.id]: 1200 } });
  await createTask(server, adminJar, target.id, { title: "Estimate", customFields: { [field.id]: 3500 } });
  const url = `/?workspace=${workspaceId}&project=${target.id}&view=list`;
  await page.goto(url);
  await page.click("[data-cf-columns]");
  await page.click("[data-cf-show-now]");
  const price = field.id;
  const header = (id: string) => page.locator(`[data-column-id="${id}"]`);
  const order = () => page.locator("[data-column-id]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-column-id")));
  await expect(header(price)).toBeVisible();
  return { base, url, price, header, order };
}

test("Phase 19 moves mixed columns, cancels gestures and resizes a single track without losing values or drafts", async () => {
  const page = await adminContext.newPage();
  const { price, header, order } = await columnFixture(page);
  const before = await order();
  const row = page.locator("[data-task-row]").filter({ hasText: "Quotation" });
  const priceCell = row.locator("[data-cf-cell]");
  await priceCell.locator("[data-cf-value]").click();
  await priceCell.locator("[data-cf-input]").fill("2300");
  const start = (await header(price).boundingBox())!;
  const target = (await header("assignee").boundingBox())!;
  const begin = async () => {
    await page.mouse.move(start.x + 26, start.y + 17);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width - 24, target.y + 17, { steps: 8 });
    await expect(page.locator(".prood-column-line")).toBeVisible();
    await expect(page.locator(".prood-column-ghost")).toHaveText("Price");
  };
  await begin();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await order()).toEqual(before);
  await expect(page.locator("[data-column-menu]")).toHaveCount(0);
  await begin();
  await page.mouse.up();
  const mixed = ["title", "status", "assignee", price, "startOn", "dueOn", "progress"];
  await expect.poll(order).toEqual(mixed);
  await expect(priceCell.locator("[data-cf-input]")).toHaveValue("2300");
  await priceCell.locator("[data-cf-input]").press("Escape");
  await expect(priceCell).toHaveText(/1200/);
  expect(await priceCell.evaluate(el => (el as HTMLTableCellElement).cellIndex)).toBe(4);
  await expect(page.locator("[data-column-menu]")).toHaveCount(0);
  const grip = page.locator('[data-column-resize="assignee"]');
  const box = (await grip.boundingBox())!;
  const previousTitle = (await header("title").boundingBox())!.width;
  const resize = async () => {
    await page.mouse.move(box.x + 5, box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + 67, box.y + 12, { steps: 6 });
    await expect(header("assignee")).toHaveCSS("width", "212px");
    await expect(header(price)).toHaveCSS("width", "148px");
    expect(Math.abs((await header("title").boundingBox())!.width - previousTitle)).toBeLessThan(1);
  };
  await resize();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(header("assignee")).toHaveCSS("width", "150px");
  await resize();
  await page.mouse.up();
  await page.reload();
  await expect(header("assignee")).toHaveCSS("width", "212px");
  expect(await order()).toEqual(mixed);
  await expect(priceCell).toHaveText(/1200/);
  await grip.press("ArrowRight");
  await expect(header("assignee")).toHaveCSS("width", "220px");
  await header("assignee").locator("button").click();
  await page.click("[data-column-action=reset]");
  await expect(header("assignee")).toHaveCSS("width", "150px");
  await header(price).locator("button").press("Alt+ArrowLeft");
  await expect.poll(order).toEqual(["title", "status", price, "assignee", "startOn", "dueOn", "progress"]);
  await page.close();
});

test("Phase 19 saves mixed settings privately until shared, including title width and hidden fields", async ({ browser }) => {
  const page = await adminContext.newPage();
  const { price, header, order } = await columnFixture(page);
  await page.click("[data-add-view-tab]");
  await page.fill("[data-view-tab-name-input]", "Procurement");
  await page.selectOption("[data-view-tab-kind-select]", "list");
  await page.click("[data-view-tab-submit]");
  await page.click("[data-custom-view-tab]");
  await expect(page).toHaveURL(/viewTab=/);
  await expect(header(price)).toBeVisible();
  const url = page.url();
  await page.click("[data-list-columns-toggle]");
  const size = page.locator('[data-column-width="title"]');
  await size.fill("368");
  await size.press("Enter");
  await expect(header("title")).toHaveCSS("width", "368px");
  await page.locator('[data-column-toggle="startOn"]').uncheck();
  const handle = page.locator(`[data-column-grab="${price}"]`);
  await handle.scrollIntoViewIfNeeded();
  const from = (await handle.boundingBox())!;
  const to = (await page.locator('[data-list-column-row="dueOn"]').boundingBox())!;
  await page.mouse.move(from.x + 12, from.y + 12);
  await page.mouse.down();
  await page.mouse.move(to.x + 24, to.y + 6, { steps: 8 });
  await page.mouse.up();
  const expected = ["title", "status", "assignee", price, "dueOn", "progress"];
  await expect.poll(order).toEqual(expected);
  await page.reload();
  await expect(header(price)).toBeVisible();
  expect(await order()).toEqual(expected);
  const other = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  try {
    await other.page.goto(url);
    await expect(other.page.locator("[data-column-id=startOn]")).toBeVisible();
    await expect(other.page.locator("[data-cf-header]")).toHaveCount(0);
    await page.click("[data-list-columns-toggle]");
    const changed = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("/views/"));
    page.once("dialog", dialog => dialog.accept());
    await page.click("[data-column-share]");
    expect((await changed).ok()).toBe(true);
    await other.page.reload();
    await expect(other.page.locator("[data-cf-header]")).toBeVisible();
    await expect(other.page.locator("[data-column-id=title]")).toHaveCSS("width", "368px");
    expect(await other.page.locator("[data-column-id]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-column-id")))).toEqual(expected);
  } finally {
    await other.context.close();
    await page.close();
  }
});

test("Phase 19 restores hidden widths and protects a newer change in another tab", async () => {
  const page = await adminContext.newPage();
  const { price, header, order, url } = await columnFixture(page);
  await header(price).locator("button").press("Alt+ArrowLeft");
  const original = await order();
  const stale = await adminContext.newPage();
  await stale.goto(url);
  await expect(stale.locator("[data-cf-header]")).toHaveCSS("width", "148px");
  await page.locator("[data-cf-resize]").press("ArrowRight");
  await expect(header(price)).toHaveCSS("width", "156px");
  await stale.locator("[data-cf-resize]").press("ArrowLeft");
  await expect(stale.locator("[data-list-mutation-error]")).toBeVisible();
  await expect(stale.locator("[data-cf-header]")).toHaveCSS("width", "156px");
  await stale.locator("[data-column-resize=status]").press("ArrowRight");
  await expect(stale.locator("[data-column-id=status]")).toHaveCSS("width", "138px");
  await expect(stale.locator("[data-column-error]")).toHaveCount(0);
  await stale.close();
  await page.reload();
  await expect(header("status")).toHaveCSS("width", "138px");
  await header(price).locator("button").click();
  await page.click("[data-column-action=hide]");
  await expect(header(price)).toHaveCount(0);
  await page.reload();
  await page.click("[data-list-columns-toggle]");
  await page.locator("[data-cf-toggle]").check();
  await expect(header(price)).toHaveCSS("width", "156px");
  expect(await order()).toEqual(original);
  await expect(page.locator("[data-cf-cell]").first()).toHaveText(/1200/);
  await page.locator("[data-cf-resize]").dblclick();
  await expect(header(price)).toHaveCSS("width", "96px");
  await page.click("[data-list-columns-toggle]");
  await page.click("[data-column-reset-all]");
  await expect(header(price)).toHaveCount(0);
  await page.close();
});

test("Phase 19 auto-scrolls during drag and keeps wide columns accessible beside details and on mobile", async () => {
  const page = await adminContext.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { price, header, order, url } = await columnFixture(page);
  const before = await order();
  await page.click("[data-list-columns-toggle]");
  const setWidth = async (id: string, value: number) => {
    const input = page.locator(`[data-column-width="${id}"]`);
    await input.fill(String(value));
    await input.press("Enter");
    await expect(header(id)).toHaveCSS("width", value + "px");
  };
  await setWidth("title", 500);
  await setWidth("dueOn", 300);
  await setWidth("progress", 350);
  await page.click("[data-list-columns-toggle]");
  const view = page.locator("[data-list-scroll]");
  const bounds = (await view.boundingBox())!;
  const source = (await header("status").boundingBox())!;
  await page.mouse.move(source.x + 30, source.y + 15);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 50, source.y + 15, { steps: 6 });
  await expect.poll(() => view.evaluate(el => el.scrollLeft)).toBeGreaterThan(48);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await order()).toEqual(before);
  await view.evaluate(el => { el.scrollLeft = 0; });
  await page.locator("[data-list-open-task]").first().click();
  await expect(page.locator(".prood-task-pane")).toBeVisible();
  await expect(header("title")).toHaveCSS("width", "500px");
  await page.locator("[data-task-pane-more]").click();
  await page.locator("[data-task-pane-more-compare]").click();
  await view.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await expect(header(price)).toBeInViewport();
  expect(await header(price).evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })).toBe(true);
  await page.goto(url);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("[data-cf-cell]").first()).toBeVisible();
  expect(await view.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(header("title")).toHaveCSS("width", "500px");
  expect(await order()).toEqual(before);
  await page.close();
});

test("Phase 19 keeps personal widths on a shared version conflict and resets to the latest default", async () => {
  const page = await adminContext.newPage();
  const { base, header, price } = await columnFixture(page);
  await openColumnView(page);
  await page.locator("[data-cf-resize]").press("ArrowRight");
  await expect(header(price)).toHaveCSS("width", "156px");
  const tabs = await api<{ tabs: { id: string; version: number }[] }>(server.baseURL, base + "/views", { jar: adminJar });
  const tab = tabs.data.tabs[0]!;
  const path = base + "/views/" + tab.id;
  // Publish after the browser has read the version, before its PATCH reaches
  // the server. This avoids depending on the timing of live view updates.
  await page.route("**" + path, async route => {
    if (route.request().method() === "PATCH") {
      const other = await api(server.baseURL, path, { jar: adminJar, method: "PATCH",
        json: { expectedVersion: tab.version, layout: { columnWidths: { title: 332 } } } });
      expect(other.status).toBe(200);
    }
    await route.continue();
  });
  await page.click("[data-list-columns-toggle]");
  const rejected = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(path));
  page.once("dialog", dialog => dialog.accept());
  await page.click("[data-column-share]");
  expect((await rejected).status()).toBe(409);
  const conflict = page.locator("[data-view-tabs-error]");
  await expect(conflict).toBeVisible();
  // A later catalog refresh must update the tab without erasing the failed save.
  const latest = await api<{ tabs: { version: number }[] }>(server.baseURL, base + "/views", { jar: adminJar });
  expect((await api(server.baseURL, path, { jar: adminJar, method: "PATCH",
    json: { expectedVersion: latest.data.tabs[0]!.version, name: "Updated quotes" } })).status).toBe(200);
  await page.evaluate(() => window.dispatchEvent(new Event("prood:view-tabs-refresh")));
  await expect(page.locator("[data-custom-view-tab]")).toContainText("Updated quotes");
  await expect(conflict).toBeVisible();
  await page.click('[data-builtin-view-tab="list"]');
  await expect(conflict).toHaveCount(0);
  await page.click("[data-custom-view-tab]");
  await expect(page).toHaveURL(/viewTab=/);
  await expect(conflict).toHaveCount(0);
  await page.reload();
  await expect(header(price)).toHaveCSS("width", "156px");
  await expect(conflict).toHaveCount(0);
  await page.click("[data-list-columns-toggle]");
  await page.click("[data-column-reset-all]");
  await expect(header(price)).toHaveCount(0);
  await expect(header("title")).toHaveCSS("width", "332px");
  await page.close();
});

test("Phase 19 keeps the column menu usable through a pending cell save and refresh", async () => {
  const page = await adminContext.newPage();
  const { price, header, base } = await columnFixture(page);
  const cell = page.locator("[data-task-row]").filter({ hasText: "Quotation" }).locator("[data-cf-cell]");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/tasks/*/custom-fields", async route => {
    if (route.request().method() === "PUT") await gate;
    await route.continue();
  });
  try {
    await cell.locator("[data-cf-value]").click();
    await cell.locator("[data-cf-input]").fill("1340");
    const sending = page.waitForRequest(r => r.method() === "PUT" && r.url().endsWith("/custom-fields"));
    await cell.locator("[data-cf-input]").press("Enter");
    await sending;
    await header(price).locator("button").click();
    const menu = page.locator("[data-column-menu]");
    await expect(menu).toBeVisible();
    const refresh = page.waitForResponse(r => r.url().includes(base + "/tasks") && r.request().method() === "GET");
    release();
    await refresh;
    await expect(cell).toContainText("1340");
    await menu.locator("[data-column-action=left]").click({ timeout: 5000 });
    await expect(page.locator("[data-cf-header] + [data-column-id=progress]")).toHaveCount(1);
    await page.reload();
    await expect(cell).toContainText("1340");
    await expect(page.locator("[data-cf-header] + [data-column-id=progress]")).toHaveCount(1);
  } finally {
    release();
    await page.close();
  }
});

async function openColumnView(page: Page) {
  await page.click("[data-add-view-tab]");
  await page.fill("[data-view-tab-name-input]", "Quotes");
  await page.selectOption("[data-view-tab-kind-select]", "list");
  await page.click("[data-view-tab-submit]");
  await page.click("[data-custom-view-tab]");
  await expect(page).toHaveURL(/viewTab=/);
  await expect(page.locator("[data-cf-header]")).toBeVisible();
}

test("Phase 19.1 rejects a manager opened before a live view update without losing the private draft", async () => {
  const page = await adminContext.newPage();
  const { base, price, header } = await columnFixture(page);
  await openColumnView(page);
  const read = async () => (await api<{ tabs: { id: string; version: number; layout: unknown }[] }>(
    server.baseURL, base + "/views", { jar: adminJar })).data.tabs[0]!;
  const before = await read();
  const path = base + "/views/" + before.id;
  await page.click("[data-cf-columns]");
  await page.fill("[data-cf-width]", "203");
  const layout = { groupBy: "status", sortBy: "title", columnWidths: { title: 380 } };
  expect((await api(server.baseURL, path, { method: "PATCH", jar: adminJar,
    json: { expectedVersion: before.version, layout } })).status).toBe(200);
  // Wait until the live shell has learned about the new version while the dialog is still open.
  await page.evaluate(() => window.dispatchEvent(new Event("prood:view-tabs-refresh")));
  await expect(page.locator("[data-list-group-by]")).toHaveValue("status");
  const sent = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(path));
  page.once("dialog", d => d.accept());
  await page.click("[data-cf-share]");
  const response = await sent;
  expect(response.request().postDataJSON().expectedVersion).toBe(before.version);
  expect(response.status()).toBe(409);
  await expect(page.locator("[data-view-tabs-error]")).toBeVisible();
  expect((await read()).layout).toEqual(layout);
  await page.reload();
  await expect(header(price)).toHaveCSS("width", "203px");
  await page.close();
});

test("Phase 19.1 a field load failure protects personal and shared columns until retry", async () => {
  const page = await adminContext.newPage();
  const { base, price, header } = await columnFixture(page);
  await openColumnView(page);
  await page.click("[data-list-columns-toggle]");
  const saved = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("/views/"));
  page.once("dialog", d => d.accept());
  await page.click("[data-column-share]");
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await page.locator("[data-cf-resize]").press("ArrowRight");
  await expect(header(price)).toHaveCSS("width", "156px");
  const writes: string[] = [];
  page.on("request", r => { if (r.method() === "PATCH" && r.url().includes("/views/")) writes.push(r.url()); });
  await page.route("**" + base + "/custom-fields*", route =>
    route.fulfill({ status: 503, json: { messageKey: "error.generic" } }));
  await page.reload();
  await expect(page.locator("[data-column-retry]")).toBeVisible();
  await expect(page.locator("[data-column-button=status]")).toBeDisabled();
  await expect(page.locator("[data-column-share],[data-column-reset-all],[data-column-resize]")).toHaveCount(0);
  await page.unrouteAll();
  await page.click("[data-column-retry]");
  await expect(header(price)).toHaveCSS("width", "156px");
  await expect(page.locator("[data-column-error]")).toHaveCount(0);
  await page.click("[data-list-columns-toggle]");
  await page.click("[data-column-reset-all]");
  await expect(header(price)).toHaveCSS("width", "148px");
  await expect(page.locator("[data-cf-cell]").first()).toContainText("1200");
  expect(writes).toEqual([]);
  await page.close();
});

test("Phase 19.1 resizing keeps unfinished progress, and an empty input never saves zero", async () => {
  const page = await adminContext.newPage();
  const { header } = await columnFixture(page);
  const trigger = page.locator("[data-inline-edit-progress]").first();
  const input = page.locator("[data-inline-progress-input]");
  await trigger.click();
  await input.fill("71");
  const saved = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("/tasks/"));
  await input.press("Enter");
  expect((await saved).ok()).toBe(true);
  await page.reload();
  const writes: string[] = [];
  page.on("request", r => { if (r.method() === "PATCH" && r.url().includes("/tasks/")) writes.push(r.url()); });
  await trigger.click();
  await expect(input).toHaveValue("71");
  for (const value of ["", "35"]) {
    await input.fill(value);
    const grip = (await page.locator("[data-column-resize=assignee]").boundingBox())!;
    await page.mouse.move(grip.x + 3, grip.y + 12);
    await page.mouse.down();
    await page.mouse.move(grip.x + 25, grip.y + 12, { steps: 5 });
    await page.mouse.up();
    await expect(header("assignee")).toHaveCSS("width", value ? "194px" : "172px");
    await expect(input).toHaveValue(value);
  }
  await input.fill("");
  await input.press("Enter");
  await expect(trigger).toBeVisible();
  expect(writes).toEqual([]);
  await page.reload();
  await trigger.click();
  await expect(input).toHaveValue("71");
  await page.close();
});


test("Phase 19.1 restores a middle column in place from every field-manager control", async () => {
  const page = await adminContext.newPage();
  const { base, price, header, order } = await columnFixture(page);
  const count = (await api<CustomFieldDefinitionResponse>(server.baseURL, base + "/custom-fields", {
    method: "POST", jar: adminJar, json: { name: "Count", fieldType: "number" },
  })).data.field.id;
  await page.reload();
  await page.click("[data-cf-columns]");
  await page.locator(`[data-cf-show="${count}"]`).check();
  await page.click("[data-cf-apply]");
  await header(price).locator("button").press("Alt+ArrowLeft");
  await header(price).locator("[data-cf-resize]").press("ArrowRight");
  const initial = await order();
  expect(initial.slice(-3)).toEqual([price, "progress", count]);
  for (const action of ["checkbox", "show", "menu"]) {
    await header(price).locator("button").click();
    await page.click("[data-column-action=hide]");
    await expect(header(price)).toHaveCount(0);
    await page.click("[data-cf-columns]");
    if (action === "checkbox") {
      await page.locator(`[data-cf-show="${price}"]`).check();
      await page.click("[data-cf-apply]");
    } else if (action === "show") {
      await page.click(`[data-cf-show-now="${price}"]`);
    } else {
      await page.click(`[data-cf-more="${price}"]`);
      await page.click("[data-cf-action=show]");
    }
    await expect(header(price)).toHaveCSS("width", "156px");
    expect(await order()).toEqual(initial);
  }
  await page.close();
});

test("Phase 19.1 only manual title sizing disables automatic sizing, even on wide screens", async () => {
  const page = await adminContext.newPage();
  await page.setViewportSize({ width: 2560, height: 1024 });
  const { header } = await columnFixture(page);
  const titleSize = () => header("title").evaluate(el => (el as HTMLElement).offsetWidth);
  const original = await titleSize();
  expect(original).toBeGreaterThan(1200);
  await page.locator("[data-column-resize=status]").press("ArrowRight");
  expect(await titleSize()).toBe(original - 8);
  await page.reload();
  await expect(header("status")).toHaveCSS("width", "138px");
  await page.setViewportSize({ width: 1440, height: 900 });
  expect(await titleSize()).toBeLessThan(500);
  await page.click("[data-list-columns-toggle]");
  await expect(page.locator("[data-column-width=title]")).toHaveValue("");
  const size = page.locator("[data-column-width=dueOn]");
  await size.fill("180");
  await size.press("Enter");
  await expect(header("dueOn")).toHaveCSS("width", "180px");
  await expect(page.locator("[data-column-width=title]")).toHaveValue("");
  await page.close();
});

test("Phase 19.1 the detail pane keeps its compact columns and a readable title through resize", async () => {
  const page = await adminContext.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  const { header, price } = await columnFixture(page);
  await header(price).locator("button").click();
  await page.click("[data-column-action=hide]");
  await page.locator("[data-list-open-task]").first().click();
  await expect(page.locator("[data-task-pane-title]")).toBeVisible();
  await page.locator("[data-task-pane-more]").click();
  await page.locator("[data-task-pane-more-compare]").click();
  const geometry = () => page.locator("[data-column-id]").evaluateAll(nodes =>
    Object.fromEntries(nodes.map(n => [n.getAttribute("data-column-id"), n.getBoundingClientRect().width])));
  const before = await geometry();
  expect(before.title).toBeGreaterThan(220);
  expect(before.startOn).toBe(0);
  expect(before.progress).toBe(0);
  const grip = page.locator("[data-column-resize=dueOn]");
  const bounds = (await grip.boundingBox())!;
  await page.mouse.move(bounds.x + 4, bounds.y + 8);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 24, bounds.y + 8, { steps: 5 });
  await expect(header("dueOn")).toHaveCSS("width", "150px");
  expect((await geometry()).progress).toBe(0);
  await page.mouse.up();
  const after = await geometry();
  expect(after).toEqual({ ...before, title: before.title - 20, dueOn: 150 });
  await grip.press("ArrowRight");
  await expect(header("dueOn")).toHaveCSS("width", "158px");
  await expect(header("progress")).toBeHidden();
  await page.click("[data-task-pane-close]");
  await expect(header("progress")).toBeVisible();
  await expect(header("dueOn")).toHaveCSS("width", "158px");
  await page.close();
});

test("Phase 19.1 Tab follows mixed editable cells, skips hidden tracks and retains focus at the end", async () => {
  const page = await adminContext.newPage();
  const { header, price } = await columnFixture(page);
  const rows = page.locator("[data-task-row]");
  const first = rows.first();
  await header(price).locator("button").press("Alt+ArrowLeft");
  await header(price).locator("button").press("Alt+ArrowLeft");
  await header("dueOn").locator("button").click();
  await page.click("[data-column-action=hide]");
  await first.locator("[data-cf-value]").click();
  await first.locator("[data-cf-input]").press("Tab");
  await expect(first.locator("[data-inline-progress-input]")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(first.locator("[data-cf-input]")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(first.locator("[data-inline-start-input]")).toBeFocused();
  await page.keyboard.press("Escape");
  await header(price).locator("button").press("Alt+ArrowRight");
  await first.locator("[data-cf-value]").click();
  await page.keyboard.press("Tab");
  await expect(rows.last().locator("[data-inline-title-input]")).toBeFocused();
  await page.keyboard.press("Escape");
  await rows.last().locator("[data-cf-value]").click();
  await page.keyboard.press("Tab");
  await expect(rows.last().locator("[data-cf-value]")).toBeFocused();
  await page.close();
});
