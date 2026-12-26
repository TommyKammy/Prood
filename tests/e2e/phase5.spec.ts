import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, USER_PASSWORD, VIEWER_EMAIL,
  api, bootstrapAdmin, createProject, createTask, createWorkspace, getTask, inviteUser, startE2EServer,
} from "./helpers.js";

async function login(page: Page, url: string, email = ADMIN_EMAIL) {
  const response = await page.request.post(url + "/api/auth/sign-in/email", {
    headers: { origin: url },
    data: { email, password: email === ADMIN_EMAIL ? ADMIN_PASSWORD : USER_PASSWORD },
  });
  expect(response.ok()).toBe(true);
}

async function setup(server: Awaited<ReturnType<typeof startE2EServer>>) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "studio");
  const project = await createProject(server, jar, ws.id, "Launch");
  const wsUrl = "/api/v1/workspaces/" + ws.id;
  const today = (await api<MyTasksResponse>(server.baseURL, wsUrl + "/my-tasks", { jar })).data.asOfDate;
  const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
  return { jar, ws, project, url, me, today };
}

test("Ctrl+K survives a late realtime refresh during the first search import", async ({ page }) => {
  const server = await startE2EServer();
  let connect!: () => void;
  let load!: () => void;
  const events = new Promise<void>(resolve => { connect = resolve; });
  const chunk = new Promise<void>(resolve => { load = resolve; });
  try {
    const { jar, ws, project, url } = await setup(server);
    await createTask(server, jar, project.id, { title: "Launch checklist" });
    await login(page, server.baseURL);
    // Hold SSE until the initial snapshot is visible. Deliver its catch-up
    // snapshot while the search dialog module is still loading.
    const search = /\/search-dialog-[^/]+\.js$/;
    await page.route(`**/workspaces/${ws.id}/events*`, async route => {
      await events;
      await route.continue();
    });
    await page.route(search, async route => {
      await chunk;
      await route.continue();
    });
    await page.goto(url + "&view=list");
    await expect(page.getByText("Launch checklist", { exact: true }).first()).toBeVisible();
    const opener = page.locator("[data-sidebar-toggle]");
    await opener.focus();
    const importing = page.waitForRequest(search);
    await page.keyboard.press("Control+k");
    await importing;
    await createTask(server, jar, project.id, { title: "Launch follow-up" });
    connect();
    await expect(page.getByText("Launch follow-up", { exact: true }).first()).toBeVisible();
    load();
    const input = page.locator("[data-search-input]");
    await expect(input).toBeFocused();
    await input.fill("Launch follow-up");
    await expect(page.locator("[data-search-result-id]")).toHaveCount(1);
    await input.press("Escape");
    await expect(opener).toBeFocused();
  } finally {
    connect();
    load();
    await server.close();
  }
});

test("Palette opens projects and reruns saved relative filters beyond the first 20 hits", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, ws, project, url, today, me } = await setup(server);
    const other = await createProject(server, jar, ws.id, "新サービス開発");
    for (let i = 1; i <= 22; i++) {
      await createTask(server, jar, project.id, { title: "公開準備 " + i, ...(i === 1 && { assigneeId: me, dueOn: today }) });
    }
    await login(page, server.baseURL);
    await page.goto(url + "&view=list");
    const opener = page.locator("[data-sidebar-toggle]");
    await opener.focus();
    await page.keyboard.press("Control+k");
    const input = page.locator("[data-search-input]");
    await input.fill("サービス");
    await expect(page.locator("[data-entity-type=project]")).toHaveCount(1);
    // Force replacement of the browser's native dialog opener during search.
    await opener.evaluate(button => { button.setAttribute("data-before-refresh", "true"); });
    await page.evaluate(() => window.dispatchEvent(new Event("prood:preferences-refresh")));
    await expect(opener).not.toHaveAttribute("data-before-refresh", "true");
    await input.press("Escape");
    await expect(opener).toBeFocused();
    await page.keyboard.press("Control+k");
    await expect(page.locator("[data-search-select=" + other.id + "]")).toBeVisible();
    await input.press("ArrowDown");
    await input.press("Enter");
    await expect(page.locator("[data-project-header] h1")).toHaveText(other.name);
    await page.keyboard.press("Control+k");
    await input.fill("公開準備");
    const results = page.locator("[data-search-result-id]");
    await expect(results).toHaveCount(20);
    const actions = results.first().locator("details");
    await actions.locator("summary").click();
    await input.focus();
    await input.press("ArrowUp");
    await expect(results.last().locator("[data-search-select]")).toHaveAttribute("aria-current", "true");
    await expect(actions).toHaveJSProperty("open", true);
    await input.press("ArrowDown");
    await expect(results.first().locator("[data-search-select]")).toHaveAttribute("aria-current", "true");
    await expect(input).toBeFocused();
    await actions.locator("summary").click();
    await page.click("[data-search-more]");
    await expect(results).toHaveCount(22);
    await expect(page.locator("[data-search-more]")).toBeHidden();
    await page.click(".prood-search-details summary");
    await page.selectOption("[data-search-project]", project.id);
    await page.selectOption("[data-search-assignee]", "me");
    await page.selectOption("[data-search-due]", "this_week");
    await page.selectOption("[data-search-completion]", "incomplete");
    await expect(results).toHaveCount(1);
    await page.fill("[data-search-name]", "This week");
    await page.click("[data-save-search]");
    await input.press("Escape");
    await createTask(server, jar, project.id, { title: "公開準備 extra", assigneeId: me, dueOn: today });
    await page.reload();
    await expect(opener).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.click("[data-search-saved]");
    await expect(results).toHaveCount(2);
    await input.fill("");
    await expect(results).toHaveCount(2);
  } finally { await server.close(); }
});

test("My order and saved tabs persist without changing shared task fields", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, url, me, today } = await setup(server);
    const a = await createTask(server, jar, project.id, { title: "A", assigneeId: me, dueOn: today });
    const b = await createTask(server, jar, project.id, { title: "B", assigneeId: me, dueOn: today });
    await login(page, server.baseURL);
    await page.goto(url + "&view=my-tasks");
    const rows = page.locator("[data-my-row]");
    await expect(rows).toHaveCount(2);
    await page.selectOption("[data-my-action=sort]", "manual");
    const first = await rows.first().getAttribute("data-my-row");
    await rows.last().locator("[data-my-grip]").press("Alt+ArrowUp");
    await expect(rows.last()).toHaveAttribute("data-my-row", first!);
    await page.click("[data-my-save-view]");
    await page.fill("[data-my-view-name]", "Today");
    await page.click("[data-my-view-save]");
    await page.selectOption("[data-my-action=sort]", "title");
    await page.reload();
    await page.click("[data-my-view=Today]");
    await expect(rows.last()).toHaveAttribute("data-my-row", first!);
    await rows.first().locator("[data-my-grip]").dragTo(rows.last());
    await expect(rows.first()).toHaveAttribute("data-my-row", first!);
    await page.reload();
    await expect(rows.first()).toHaveAttribute("data-my-row", first!);
    for (const { id, version, dueOn, sortOrder } of [a, b]) {
      expect((await getTask(server, jar, id)).task).toMatchObject({ version, dueOn, sortOrder });
    }
  } finally { await server.close(); }
});

test("Saved notifications and follow-ups leave the original task and unread state intact", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, url, ws } = await setup(server);
    await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    const source = await createTask(server, jar, project.id, { title: "Private source" });
    await api(server.baseURL, "/api/v1/tasks/" + source.id + "/comments", {
      method: "POST", jar, json: { body: "Private content @" + MEMBER_EMAIL },
    });
    await login(page, server.baseURL, MEMBER_EMAIL);
    await page.goto(url + "&view=inbox");
    await page.click("[data-inbox-save]");
    await page.reload();
    await page.click("[data-inbox-filter=saved]");
    await expect(page.locator("[data-inbox-item]")).toHaveAttribute("data-inbox-unread", "true");
    await page.click("[data-inbox-follow]");
    await expect(page.locator("[data-quick-source]")).toHaveAttribute("href", new RegExp(source.id));
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-inbox-follow]")).toBeFocused();
    await page.click("[data-inbox-follow]");
    await expect(page.locator("[data-quick-self]")).toBeChecked();
    await page.fill("[data-quick-title]", "Check draft");
    await page.click("[data-quick-submit]");
    await expect(page.locator("[data-quick-success]")).toBeVisible();
    await expect(page.locator("[data-inbox-item]")).toHaveAttribute("data-inbox-unread", "true");
    const mine = await page.request.get(server.baseURL + "/api/v1/workspaces/" + ws.id + "/my-tasks");
    const { tasks } = await mine.json() as MyTasksResponse;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.description).toContain(source.id);
    expect(tasks[0]?.description).not.toContain("Private");
    await page.click("[data-inbox-read]");
    await expect(page.locator("[data-inbox-item]")).toHaveAttribute("data-inbox-unread", "false");
    await expect(page.locator("[data-inbox-save]")).toHaveAttribute("aria-pressed", "true");
    await page.click("[data-inbox-archive]");
    await expect(page.locator("[data-inbox-restore]")).toBeVisible();
    await page.reload();
    await expect(page.locator("[data-inbox-restore]")).toBeVisible();
    await page.click("[data-inbox-save]");
    await expect(page.locator("[data-inbox-item]")).toHaveCount(0);
    expect((await getTask(server, jar, source.id)).task?.assigneeId).toBeNull();
  } finally { await server.close(); }
});

test("Calendar creates in the displayed month and board edits are versioned and writer-only", async ({ page, browser }) => {
  const server = await startE2EServer();
  const viewer = await browser.newPage();
  try {
    const { jar, ws, url, me } = await setup(server);
    await inviteUser(server, jar, ws.id, VIEWER_EMAIL, "viewer");
    await login(page, server.baseURL);
    await page.goto(url + "&view=calendar");
    const month = page.locator("[data-calendar-month]");
    const before = await month.getAttribute("data-calendar-month");
    await page.click("[data-calendar-nav=next]");
    await expect(month).not.toHaveAttribute("data-calendar-month", before!);
    const selected = await month.getAttribute("data-calendar-month");
    const add = page.locator("[data-calendar-add]").nth(14);
    const due = await add.getAttribute("data-calendar-add");
    await add.click();
    await expect(page.locator("#quick-due")).toHaveValue(due!);
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    await add.click();
    await page.fill("[data-quick-title]", "Workshop");
    await page.click("[data-quick-submit]");
    const chip = page.locator("[data-calendar-task]").first();
    await expect(chip).toBeVisible();
    await expect(month).toHaveAttribute("data-calendar-month", selected!);
    const id = await chip.getAttribute("data-calendar-task");
    await page.click("[data-nav-view=board]");
    await page.click("[data-board-edit]");
    await page.selectOption("[data-board-assignee]", me);
    const newDate = due!.slice(0, 8) + "21";
    await page.fill("[data-board-due]", newDate);
    await page.click("[data-board-save]");
    await expect.poll(async () => (await getTask(server, jar, id!)).task?.dueOn).toBe(newDate);
    expect((await getTask(server, jar, id!)).task?.assigneeId).toBe(me);
    await page.click("[data-nav-view=list]");
    const row = page.locator("[data-task-row=" + id + "]");
    await expect(row).toContainText("Workshop");
    await expect(row.locator("[data-task-due]")).toHaveText(newDate);
    await page.click("[data-nav-view=timeline]");
    await expect(page.locator("[data-timeline-bar=" + id + "]")).toHaveAttribute("data-due-on", newDate);
    await login(viewer, server.baseURL, VIEWER_EMAIL);
    await viewer.goto(url + "&view=board");
    await expect(viewer.locator("[data-board-card]")).toBeVisible();
    await expect(viewer.locator("[data-board-edit]")).toHaveCount(0);
    await viewer.click("[data-nav-view=calendar]");
    await expect(viewer.locator("[data-calendar-month]")).toBeVisible();
    await expect(viewer.locator("[data-calendar-add]")).toHaveCount(0);
  } finally { await viewer.close(); await server.close(); }
});
