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
    jar: adminJar, method: "PUT", json: { values: { [text]: "Other tab" } },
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
    jar: adminJar, method: "PATCH", json: { locale: "ja" },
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
    method: "PUT", jar: adminJar, json: { values: { [amount]: 8 } },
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
    jar: adminJar, method: "PATCH", json: { locale: "ja" },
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
  const write = (text: string) => api(server.baseURL, `/api/v1/tasks/${task.id}/custom-fields`, {
    method: "PUT", jar: adminJar, json: { values: { [second]: text } },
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
    const stored = JSON.parse(localStorage.getItem(key)!);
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
      json: { values: { [field.id]: [field.options[1]!.id] } } })).status).toBe(200);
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
