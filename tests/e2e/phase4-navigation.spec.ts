import { expect, test, type Page } from "@playwright/test";
import { addDaysToIsoDate, getTaskDueWeekBounds } from "@prood/domain";
import type { MeResponse, MyTasksResponse, NoteResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace,
  getTask, patchTask, startE2EServer, type E2EServer,
} from "./helpers.js";

async function prepareWorkspace(page: Page, server: E2EServer) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Team", "team");
  const project = await createProject(server, jar, ws.id, "Launch");
  const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user;
  const mine = async () => (await api<MyTasksResponse>(
    server.baseURL, "/api/v1/workspaces/" + ws.id + "/my-tasks", { jar },
  )).data;
  const today = (await mine()).asOfDate;
  const first = await createTask(server, jar, project.id, { title: "Brief", assigneeId: me.id, dueOn: today });
  await createTask(server, jar, project.id, {
    title: "Publish", assigneeId: me.id, dueOn: addDaysToIsoDate(today, 7),
  });
  const signedIn = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
    headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(signedIn.ok()).toBe(true);
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
  return { ws, first, project, jar, url, today, mine };
}

async function setup(page: Page, server: E2EServer) {
  const workspace = await prepareWorkspace(page, server);
  await page.goto(workspace.url + "&view=home");
  await page.locator("[data-nav-view=my-tasks]").click();
  const rows = page.locator("[data-my-row] [data-workbench-task]");
  await expect(rows).toHaveCount(2);
  return { ...workspace, rows };
}

async function openComparison(page: Page, server: E2EServer) {
  const workspace = await prepareWorkspace(page, server);
  await page.goto(workspace.url + "&view=list");
  await page.locator(`[data-task-row="${workspace.first.id}"] [data-inline-edit-title]`).click();
  const title = page.locator("[data-task-pane-title]");
  await expect(title).toHaveValue(workspace.first.title);
  await page.locator("[data-task-pane-more]").click();
  await page.locator("[data-task-pane-more-compare]").click();
  await expect(page.locator("[data-task-pane]")).toHaveClass(/is-comparing/);
  return { ...workspace, title };
}

test("Back to the same task from Settings keeps the editor, and closing the task flushes edits", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { title, first, jar } = await openComparison(page, server);
    const source = page.url();
    const dialog = page.locator("[data-task-pane-leave-dialog]");
    await title.fill("Pending via Settings");
    await page.locator("[data-nav-view=settings]").click();
    await expect(title).toBeHidden();
    await page.goBack();
    await expect(title).toBeVisible();
    await expect(page).toHaveURL(source);
    await expect(dialog).toHaveCount(0);
    await expect(title).toHaveValue("Pending via Settings");
    await page.locator("[data-task-pane-close]").click();
    await expect(title).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Pending via Settings");
  } finally {
    await server.close();
  }
});

test("switching projects flushes the current task before disposing its pane", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, jar, ws, url } = await prepareWorkspace(page, server);
    const other = await createProject(server, jar, ws.id, "Second project");
    await page.goto(url + "&view=list&task=" + first.id);
    const title = page.locator("[data-task-pane-title]");
    await expect(title).toHaveValue(first.title);
    await page.locator("[data-task-pane-more]").click();
    await page.locator("[data-task-pane-more-compare]").click();
    await title.fill("Leaving the current project");
    await page.locator(`[data-project-id="${other.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp("project=" + other.id));
    await expect(title).toHaveCount(0);
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Leaving the current project");
  } finally { await server.close(); }
});

test("a workspace redraw during autosave keeps the newer edit until project navigation saves it", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { first, jar, ws, url } = await prepareWorkspace(page, server);
    const other = await createProject(server, jar, ws.id, "Second project");
    await page.goto(url + "&view=list&task=" + first.id);
    const title = page.locator("[data-task-pane-title]");
    await expect(title).toHaveValue(first.title);
    await page.click("[data-task-pane-more]");
    await page.click("[data-task-pane-more-compare]");
    const edits: string[] = [];
    await page.route("**/api/v1/tasks/" + first.id, async route => {
      if (route.request().method() === "PATCH") {
        edits.push(route.request().postDataJSON().title);
        await gate;
      }
      await route.continue();
    });
    await title.fill("First edit");
    await expect.poll(() => edits).toEqual(["First edit"]);
    const latest = "編集中のタイトル";
    await title.fill(latest);
    await title.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 4, "backward"));
    const list = await page.locator("[data-list-scroll]").elementHandle();
    await page.evaluate(() => window.dispatchEvent(new Event("prood:view-tabs-refresh")));
    await list.waitForElementState("hidden");
    await expect(title).toBeFocused();
    await expect(title).toHaveValue(latest);
    expect(await title.evaluate((el: HTMLTextAreaElement) =>
      [el.selectionStart, el.selectionEnd, el.selectionDirection])).toEqual([1, 4, "backward"]);
    await page.locator(`[data-project-id="${other.id}"]`).first().click();
    await expect(title).toHaveValue(latest);
    release();
    await expect(page).toHaveURL(new RegExp("project=" + other.id));
    await expect(title).toHaveCount(0);
    expect(edits).toEqual(["First edit", latest]);
    expect((await getTask(server, jar, first.id)).task?.title).toBe(latest);
  } finally {
    release();
    await server.close();
  }
});

test("My tasks restores keyboard focus to the task after closing details and saving edits", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, jar } = await setup(page, server);
    const open = page.locator(`[data-my-row] [data-workbench-task="${first.id}"]`);
    const title = page.locator("[data-task-pane-title]");
    await open.press("Enter");
    await expect(title).toHaveValue(first.title);
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
    await page.keyboard.press("Enter");
    await title.fill("Saved in details");
    await page.locator("[data-task-pane-close]").click();
    await expect(open).toContainText("Saved in details");
    await expect(open).toBeFocused();
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Saved in details");
  } finally {
    await server.close();
  }
});

async function requestSignOut(page: Page) {
  await page.locator("[data-sidebar-account-toggle]").click();
  await page.locator("[data-sidebar-signout]").click();
}

test("Signing out from task comparison only leaves after a successful save or explicit discard", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { title, first, jar } = await openComparison(page, server);
    const stay = page.locator("[data-task-pane-leave-continue]");
    const save = page.locator("[data-task-pane-leave-save]");
    let signOuts = 0;
    page.on("request", req => { if (req.url().endsWith("/api/auth/sign-out")) signOuts++; });
    const taskUrl = "**/api/v1/tasks/" + first.id;
    await page.route(taskUrl, route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, json: { error: { code: "TEST_ERROR", messageKey: "error.generic" } } })
      : route.continue());
    await title.fill("Before sign-out");
    await expect(page.locator("[data-task-pane-save]")).toBeVisible();
    await requestSignOut(page);
    await expect(stay).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(title).toHaveValue("Before sign-out");
    await requestSignOut(page);
    await save.click();
    await expect(stay).toBeFocused();
    await expect(title).toHaveValue("Before sign-out");
    expect(signOuts).toBe(0);
    await page.unroute(taskUrl);
    await save.click();
    await expect(page.locator("[data-login-form]")).toBeVisible();
    expect(signOuts).toBe(1);
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Before sign-out");
  } finally {
    await server.close();
  }
});

test("Signing out warns about comment drafts and preserves them if sign-out fails or is cancelled", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first } = await openComparison(page, server);
    const composer = page.locator("[data-task-pane] timeline-kit textarea");
    const leave = page.locator("[data-task-pane-leave-dialog]");
    await page.locator("[data-comment-start]").click();
    await expect(page.locator("[data-comment-editor] .nb-body")).toBeVisible();
    await page.keyboard.insertText("Unsent draft");
    await expect(composer).toHaveValue("Unsent draft");
    await requestSignOut(page);
    await expect(leave).toBeVisible();
    await expect(leave.locator("[data-task-pane-leave-keep-comment]")).toHaveCount(0);
    await expect(leave.locator("[data-task-pane-leave-save]")).toHaveCount(0);
    await page.route("**/api/auth/sign-out", route => route.fulfill({ status: 503 }), { times: 1 });
    const failed = page.waitForResponse("**/api/auth/sign-out");
    await leave.locator("[data-task-pane-leave-discard]").click();
    expect((await failed).status()).toBe(503);
    await expect(composer).toHaveValue("Unsent draft");
    await page.reload();
    await expect(composer).toHaveValue("Unsent draft");
    await page.locator("[data-task-pane-close]").click();
    await page.locator("[data-task-pane-leave-keep-comment]").click();
    await expect(composer).toHaveCount(0);

    const prompt = page.waitForEvent("dialog").then(async dialog => {
      await dialog.dismiss();
      return dialog.type();
    });
    await requestSignOut(page);
    expect(await prompt).toBe("confirm");
    await page.locator(`[data-task-row="${first.id}"] [data-inline-edit-title]`).click();
    await expect(composer).toHaveValue("Unsent draft");
    await page.locator("[data-task-pane-more]").click();
    await page.locator("[data-task-pane-more-compare]").click();
    await requestSignOut(page);
    await leave.locator("[data-task-pane-leave-discard]").click();
    await expect(page.locator("[data-login-form]")).toBeVisible();
    expect(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith("prood:comment:")))).toBe(false);
  } finally {
    await server.close();
  }
});

test("Pending sign-out prevents new edits and restores editing on failure", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { title } = await openComparison(page, server);
    await title.fill("Before sign-out");
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/auth/sign-out", async route => {
      await pending;
      await route.fulfill({ status: 503 });
    }, { times: 1 });
    const started = page.waitForRequest("**/api/auth/sign-out");
    const failed = page.waitForResponse("**/api/auth/sign-out");
    await requestSignOut(page);
    await started;
    try {
      await page.keyboard.press("Escape");
      await title.focus();
      await page.keyboard.insertText("late edit");
      expect(await title.inputValue()).toBe("Before sign-out");
    } finally {
      release();
    }
    expect((await failed).status()).toBe(503);
    await expect(page.locator("[data-signout-error]")).toBeVisible();
    await title.fill("Editing again");
    await expect(title).toHaveValue("Editing again");
  } finally {
    await server.close();
  }
});

test("Signing out checks drafts kept in another workspace in this tab", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, url, first } = await openComparison(page, server);
    const other = await createWorkspace(server, jar, "Other", "other");
    const composer = page.locator("[data-task-pane] timeline-kit textarea");
    await page.locator("[data-comment-start]").click();
    await expect(page.locator("[data-comment-editor] .nb-body")).toBeVisible();
    await page.keyboard.insertText("First workspace draft");
    await expect(composer).toHaveValue("First workspace draft");
    await page.locator("[data-task-pane-close]").click();
    await page.locator("[data-task-pane-leave-keep-comment]").click();
    await expect(composer).toHaveCount(0);
    await page.goto(server.baseURL + "/?workspace=" + other.id + "&view=home");
    await expect(page.locator("[data-workspace-select]")).toHaveValue(other.id);
    const prompt = page.waitForEvent("dialog").then(async dialog => {
      await dialog.dismiss();
      return dialog.type();
    });
    await requestSignOut(page);
    expect(await prompt).toBe("confirm");
    await page.goto(url + "&view=list");
    await page.locator(`[data-task-row="${first.id}"] [data-inline-edit-title]`).click();
    await expect(composer).toHaveValue("First workspace draft");
  } finally {
    await server.close();
  }
});

test("Switching workspaces and returning preserves a kept comment", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, url, first, ws } = await prepareWorkspace(page, server);
    const other = await createWorkspace(server, jar, "Other", "other");
    await page.goto(url + "&view=list");
    const open = page.locator(`[data-task-row="${first.id}"] [data-inline-edit-title]`);
    await open.click();
    const composer = page.locator("[data-task-pane] timeline-kit textarea");
    await page.locator("[data-comment-start]").click();
    await expect(page.locator("[data-comment-editor] .nb-body")).toBeVisible();
    await page.keyboard.insertText("Kept for later");
    await expect(composer).toHaveValue("Kept for later");
    await page.locator("[data-task-pane-close]").click();
    await page.locator("[data-task-pane-leave-keep-comment]").click();
    const select = page.locator("[data-workspace-select]");
    await select.selectOption(other.id);
    await expect(select).toHaveValue(other.id);
    await page.goBack();
    await expect(select).toHaveValue(ws.id);
    await open.click();
    await expect(composer).toHaveValue("Kept for later");
  } finally {
    await server.close();
  }
});

test("Back to the same task with a picker open does not request draft discard", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { title, first, jar } = await openComparison(page, server);
    const source = page.url();
    // Test Back with an unsaved draft. An in-flight autosave intentionally blocks navigation.
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 1000);
    await title.fill("Editing with a picker");
    await page.locator("[data-nav-view=board]").click();
    await page.locator("[data-quick-person]").click();
    await expect(page.locator("[data-quick-search]")).toBeVisible();
    await expect(page).toHaveURL(/view=board(&|$)/);
    await page.goBack();
    await expect(page).toHaveURL(source);
    await expect(page.locator("[data-task-pane-leave-dialog]")).toHaveCount(0);
    await expect(title).toHaveValue("Editing with a picker");
    expect((await getTask(server, jar, first.id)).task?.title).toBe(first.title);
    await page.clock.resume();
    await expect.poll(async () => (await getTask(server, jar, first.id)).task?.title).toBe("Editing with a picker");
  } finally {
    await server.close();
  }
});

test("Back protects a draft when My tasks opened before the initial workspace load finished", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, url, ws } = await prepareWorkspace(page, server);
    const home = url + "&view=home";
    // The sidebar is usable before the workspace snapshot's first URL sync.
    const settings = "**/api/v1/workspaces/" + ws.id + "/ai/settings";
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    await page.route(settings, async route => {
      await hold;
      await route.continue();
    });
    try {
      const loading = page.waitForRequest(settings);
      await page.goto(home);
      await loading;
      await page.locator("[data-nav-view=my-tasks]").click();
      await expect(page).toHaveURL(/view=my-tasks/);
    } finally {
      resume();
    }

    await page.locator("[data-my-action=edit-" + first.id + "]").click();
    const title = page.locator("[data-my-action=title]");
    await title.fill("Early draft");
    const source = page.url();
    await page.evaluate(() => history.back());
    await expect(page.locator("[data-my-leave-dialog]")).toBeVisible();
    await expect(page).toHaveURL(source);
    await page.keyboard.press("Escape");
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Early draft");

    await page.evaluate(() => history.back());
    await page.locator("[data-my-leave=discard]").click();
    await expect(page).toHaveURL(home);
    await expect(page.locator("[data-workbench-kpi=today]")).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(source);
    await expect(page.locator("[data-my-row] [data-workbench-task]")).toContainText(["Brief"]);
  } finally {
    await server.close();
  }
});

test("My tasks protects unsaved edits across navigation, save failures, back and concurrent updates", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, jar, rows, project } = await setup(page, server);
    const title = page.locator("[data-my-action=title]");
    const choose = (choice: string) => page.locator("[data-my-leave=" + choice + "]").click();
    const home = page.locator("[data-nav-view=home]");
    const edit = page.locator("[data-my-action=edit-" + first.id + "]");
    await edit.click();
    await title.fill("Updated brief");
    await title.dispatchEvent("compositionstart");
    await title.press("Enter");
    await title.dispatchEvent("compositionend");
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
    await home.click();
    await choose("continueEditing");
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Updated brief");

    await page.route("**/api/v1/tasks/" + first.id, route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, json: { error: { code: "TEST_ERROR", messageKey: "error.generic" } } })
      : route.continue());
    await home.click();
    await choose("saveAndLeave");
    await expect(page.locator(".prood-my-list [role=alert]")).toBeVisible();
    await expect(title).toHaveValue("Updated brief");
    await expect(title).toBeFocused();
    await page.unroute("**/api/v1/tasks/" + first.id);

    await page.evaluate(() => window.history.back());
    await expect(page.locator("[data-my-leave-dialog]")).toBeVisible();
    await expect(page).toHaveURL(/view=my-tasks/);
    await page.keyboard.press("Escape");
    await expect(title).toHaveValue("Updated brief");
    await page.evaluate(() => window.history.back());
    await choose("saveAndLeave");
    await expect(page.locator("[data-workbench-kpi=today]")).toBeVisible();
    const updated = (await getTask(server, jar, first.id)).task!;
    expect(updated.title).toBe("Updated brief");
    await page.goForward();
    await expect(rows).toContainText(["Updated brief"]);
    await edit.click();
    await title.fill("Local draft");
    expect((await patchTask(server, jar, first.id, {
      title: "Other editor", expectedVersion: updated.version,
    })).status).toBe(200);
    await expect(page.locator(".prood-my-list [role=alert]")).toContainText("Other editor");
    await home.click();
    await choose("saveAndLeave");
    await expect(title).toHaveValue("Local draft");
    await page.locator("[data-project-id=" + project.id + "]").click();
    await choose("discard");
    await expect(page.locator("[data-task-row]")).toHaveCount(2);
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Other editor");
  } finally {
    await server.close();
  }
});

test("Personal filters survive reload, explicit Home shortcuts and history without leaking to another workspace", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { rows, jar, url } = await setup(page, server);
    const group = page.locator("[data-my-action=group]");
    const sort = page.locator("[data-my-action=sort]");
    await page.click("[data-my-due=next_week]");
    await group.selectOption("project");
    await sort.selectOption("priority");
    await page.reload();
    await expect(rows).toHaveText(["Publish"]);
    await expect(group).toHaveValue("project");
    await expect(sort).toHaveValue("priority");
    await page.click("[data-nav-view=home]");
    await page.click("[data-workbench-kpi=today]");
    await expect(rows).toHaveText(["Brief"]);
    await page.goBack();
    await expect(page.locator("[data-workbench-kpi=today]")).toBeFocused();
    await page.goBack();
    await expect(rows).toHaveText(["Publish"]);
    await expect(sort).toHaveValue("priority");
    await page.goto(url + "&view=my-tasks&myDue=none");
    await expect(rows).toHaveCount(0);
    await expect(page.locator("[data-my-clear]")).toBeVisible();
    await page.goto(url + "&view=my-tasks");
    await expect(rows).toHaveText(["Publish"]);
    const other = await createWorkspace(server, jar, "Other", "other");
    await page.goto(server.baseURL + "/?workspace=" + other.id + "&view=my-tasks");
    await expect(group).toHaveValue("due");
    await expect(sort).toHaveValue("due");
    await expect(page.locator("[data-my-due=all]")).toHaveAttribute("aria-pressed", "true");
  } finally {
    await server.close();
  }
});

test("Week suggestions require a choice and explain when a new task would be hidden", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { rows, today, mine } = await setup(page, server);
    const add = page.locator("[data-my-add]");
    const hint = page.locator("[data-quick-hint]");
    const submit = page.locator("[data-quick-submit]");
    await page.click("[data-my-due=next_week]");
    await add.click();
    await expect(page.locator("#quick-due")).toHaveValue("");
    await expect(hint).toContainText("Next week");
    const { start, end } = getTaskDueWeekBounds(today, "next_week");
    const options = page.locator("[data-quick-date]");
    await expect(options).toHaveCount(7);
    await expect(options.first()).toHaveAttribute("data-quick-date", start);
    await options.last().click();
    await expect(page.locator("#quick-due")).toHaveValue(end);
    await expect(hint).toBeHidden();
    await page.fill("[data-quick-title]", "Ship");
    await submit.click();
    await expect(rows).toHaveCount(2);
    expect((await mine()).tasks.find(t => t.title === "Ship")?.dueOn).toBe(end);
    await add.click();
    await page.fill("[data-quick-title]", "Unscheduled");
    await submit.click();
    await expect(page.locator("[data-quick-success=task]")).toContainText("Next week");
    await expect(rows).toHaveCount(2);
    await page.click("[data-quick-reveal]");
    await expect(rows).toHaveCount(4);
    await expect(rows).toContainText(["Unscheduled"]);
    await page.selectOption("[data-my-action=completion]", "completed");
    await add.click();
    await expect(hint).toContainText("completed");
    await page.uncheck("[data-quick-self]");
    await expect(hint).toContainText("assigned to you");
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
  } finally {
    await server.close();
  }
});

test("One back step restores the filtered project view and scroll after search or a board switch", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, url, project, ws, today } = await setup(page, server);
    const other = await createProject(server, jar, ws.id, "Other project");
    const target = await createTask(server, jar, other.id, { title: "Search destination" });
    for (let i = 0; i < 24; i++) {
      await createTask(server, jar, project.id, { title: "Review " + i, dueOn: today });
    }
    await page.setViewportSize({ width: 1280, height: 520 });
    await page.goto(url + "&view=list&dueBucket=today");
    const rows = page.locator("[data-task-row]");
    await expect(rows).toHaveCount(25);
    await page.click("[data-nav-view=board]");
    await expect(page.locator("[data-board-card]")).toHaveCount(25);
    const tasksEndpoint = (requestUrl: URL) =>
      requestUrl.pathname === `/api/v1/projects/${project.id}/tasks` &&
      requestUrl.searchParams.get("dueBucket") === "today";
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    await page.route(tasksEndpoint, async route => {
      await hold;
      await route.continue();
    }, { times: 1 });
    const refreshed = page.waitForResponse(response => tasksEndpoint(new URL(response.url())));
    const origin = rows.last();
    let cachedOrigin;
    let top = 0;
    try {
      await page.goBack();
      await expect(page).toHaveURL(/dueBucket=today/);
      await expect(rows).toHaveCount(25);
      // Stop the first Back restoration and focus the cached list before its refresh finishes.
      await page.keyboard.press("Tab");
      await expect(async () => {
        top = await origin.evaluate(el => {
          el.scrollIntoView({ block: "nearest" });
          el.focus({ preventScroll: true });
          return window.scrollY;
        });
        expect(top).toBeGreaterThan(0);
        await expect(origin).toBeFocused({ timeout: 1000 });
      }).toPass({ timeout: 5000 });
      cachedOrigin = await origin.elementHandle();
      await page.keyboard.press("Control+k");
      await expect(page.locator("[data-search-input]")).toBeFocused();
    } finally {
      resume();
    }
    expect((await refreshed).ok()).toBe(true);
    // A late list response replaces the original row while the search dialog holds focus.
    await expect.poll(() => cachedOrigin.evaluate(el => el.isConnected)).toBe(false);
    await page.fill("[data-search-input]", "Search destination");
    await page.locator("[data-search-select=" + target.id + "]").click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue("Search destination");
    await page.goBack();
    await expect(page).toHaveURL(/dueBucket=today/);
    await expect(rows).toHaveCount(25);
    await expect(page.locator("[data-task-pane-title]")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(top);
    await expect(origin).toBeFocused();
    await page.goForward();
    const paneTitle = page.locator("[data-task-pane-title]");
    await expect(paneTitle).toHaveValue("Search destination");
    await expect(page).toHaveURL(new RegExp("task=" + target.id));
    await paneTitle.fill("Unsaved details");
    await page.evaluate(() => history.back());
    await expect(page.locator("[data-task-pane-leave-dialog]")).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]task=/);
    await expect(paneTitle).toHaveCount(0);
    expect((await getTask(server, jar, target.id)).task?.title).toBe("Unsaved details");
    await expect(origin).toBeFocused();
  } finally {
    await server.close();
  }
});

test("Search results reuse the task detail leave guard and preserve the source route", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, jar, project, url, ws } = await setup(page, server);
    const target = await createTask(server, jar, project.id, { title: "Search task destination" });
    const note = await api<NoteResponse>(
      server.baseURL, `/api/v1/workspaces/${ws.id}/notes`, {
        method: "POST", jar, json: { projectId: project.id, title: "Search note destination" },
      },
    );
    expect(note.status).toBe(201);

    await page.goto(`${url}&view=list&task=${first.id}`);
    const title = page.locator("[data-task-pane-title]");
    const input = page.locator("[data-search-input]");
    const guard = page.locator("[data-task-pane-leave-dialog]");
    const sourceRoute = new RegExp(`[?&]task=${first.id}`);
    const chooseResult = async (query: string, id: string) => {
      await page.keyboard.press("Control+k");
      await expect(input).toBeFocused();
      await input.fill(query);
      await page.locator(`[data-search-select="${id}"]`).click();
    };

    await expect(title).toHaveValue("Brief");
    await page.route("**/api/v1/tasks/" + first.id, route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } })
      : route.continue());
    await title.fill("Draft brief");
    await expect(page.locator("[data-task-pane-save]")).toBeVisible();
    await page.unroute("**/api/v1/tasks/" + first.id);
    await chooseResult("Brief", first.id);
    await expect(guard).toHaveCount(0);
    await expect(title).toHaveValue("Draft brief");
    await expect(page).toHaveURL(sourceRoute);

    await chooseResult(target.title, target.id);
    const keepEditing = guard.locator("[data-task-pane-leave-continue]");
    await expect(keepEditing).toBeFocused();
    await keepEditing.click();
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Draft brief");
    await expect(page).toHaveURL(sourceRoute);

    await chooseResult(target.title, target.id);
    await guard.locator("[data-task-pane-leave-discard]").click();
    await expect(title).toHaveValue(target.title);
    await expect(page).toHaveURL(new RegExp(`[?&]task=${target.id}`));
    await expect(guard).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(sourceRoute);
    await expect(title).toHaveValue("Brief");

    await chooseResult(project.name, project.id);
    await expect(title).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]task=/);
    const source = page.locator(`[data-task-row="${first.id}"] [data-list-open-task]`);
    await source.click();
    await title.fill("Saved from search");
    await chooseResult(note.data.note.title, note.data.note.id);
    await expect(page).toHaveURL(/[?&]view=notes/);
    await expect(page.locator("[data-knowledge-editor]")).toBeVisible();
    await expect(guard).toHaveCount(0);
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Saved from search");
  } finally {
    await server.close();
  }
});

test("An assignment change keeps the unsaved local input available to copy", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, jar } = await setup(page, server);
    await page.click("[data-my-action=edit-" + first.id + "]");
    const title = page.locator("[data-my-action=title]");
    await title.fill("Preserve this");
    expect((await patchTask(server, jar, first.id, {
      expectedVersion: first.version, assigneeId: null,
    })).status).toBe(200);
    await page.click("[data-workbench-refresh]");
    await expect(page.locator(".prood-my-list [role=alert]")).toContainText("no longer editable");
    await expect(title).toHaveValue("Preserve this");
    await expect(page.locator("[data-my-action=save]")).toBeDisabled();
    await title.press("Escape");
    await expect(title).toHaveCount(0);
  } finally {
    await server.close();
  }
});
