import { login } from "./phase32-board.js";
import { expect, test } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createWorkspace, createProject, createTask,
  getTask, inviteUser, MEMBER_EMAIL, USER_PASSWORD, startE2EServer } from "./helpers.js";

test("manage workflow choices from task detail and list without changing the current task implicitly", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "status-editor");
    const project = await createProject(server, jar, ws.id, "Review");
    const todo = project.statuses[0]!;
    const task = await createTask(server, jar, project.id, { title: "Check", statusId: todo.id });
    const read = async () => (await getTask(server, jar, task.id)).task;
    const stages = () => server.db.uow.run(repos => repos.statuses.listByProject(project.id));
    const login = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.ok()).toBe(true);
    await page.addInitScript(() => localStorage.setItem("prood-locale", "ja"));
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list&task=" + task.id);
    const pane = page.locator("[data-task-pane]");
    const status = pane.locator("[data-task-pane-status]");
    const editor = page.locator("[data-status-editor]");
    const submit = editor.locator("[data-status-submit]");
    await status.click();
    await pane.locator("[data-quick-search]").fill("Draft");
    await pane.locator("[data-status-action=add]").click();
    await expect(editor.locator("[data-status-name]")).toHaveValue("Draft");
    await editor.locator("[data-status-name]").fill(todo.name);
    await submit.click();
    await expect(editor.locator("[role=alert]")).not.toBeEmpty();
    await editor.locator("[data-status-name]").fill("Draft");
    await editor.locator("select[data-cf-color]").selectOption("pink");
    await submit.click();
    await expect(editor).toHaveCount(0);
    await expect(status.locator("option").last()).toHaveText("Draft");
    await expect(status).toHaveValue(todo.id);
    const draft = (await stages()).at(-1)!;
    expect(draft).toMatchObject({ name: "Draft", color: "pink", category: "todo" });
    await pane.locator("[data-task-pane-close]").click();
    const cell = page.locator(`[data-inline-edit-status="${task.id}"]`);
    const inline = page.locator(`[data-inline-status-select="${task.id}"]`);
    await cell.click();
    await inline.selectOption("__add_status__");
    await editor.locator("[data-status-name]").fill("Pending");
    await editor.locator("[data-status-category]").selectOption("in_progress");
    await submit.click();
    await expect(editor).toHaveCount(0);
    expect(await read()).toMatchObject({ version: task.version, statusId: todo.id, completedAt: null });
    const pending = (await stages()).at(-1)!;
    expect(pending).toMatchObject({ name: "Pending", category: "in_progress" });
    await cell.click();
    await inline.selectOption(draft.id);
    await expect.poll(read).toMatchObject({ statusId: draft.id, completedAt: null });
    await expect(cell.locator("[data-cf-color=pink]")).toHaveText("Draft");

    const open = async () => {
      await page.locator("[data-column-button=status]").click();
      await page.locator("[data-column-menu=status] [data-column-action=edit]").click();
    };
    await open();
    const row = editor.locator(".prood-status-row").filter({ hasText: "Draft" });
    await row.locator("[data-status-move='-1']").click();
    await expect(editor.locator("[data-status-edit]").nth(2)).toContainText("Draft");
    await row.locator("[data-status-edit]").click();
    await editor.locator("[data-status-name]").fill("Writing");
    await editor.locator("select[data-cf-color]").selectOption("amber");
    await submit.click();
    await expect(editor.locator("[data-status-edit]").nth(2)).toContainText("Writing");
    await page.keyboard.press("Escape");
    await expect(cell.locator("[data-cf-color=amber]")).toHaveText("Writing");
    await page.reload();
    await expect(cell.locator("[data-cf-color=amber]")).toHaveText("Writing");
    const current = await stages();
    expect(current[2]).toMatchObject({ id: draft.id, optionId: draft.optionId, name: "Writing", color: "amber" });
    expect(current.map(s => s.position)).toEqual([0, 1, 2, 3, 4]);
    await open();
    // Keep the manager open while a second admin edits the same definition.
    const path = "/api/v1/projects/" + project.id + "/statuses/" + draft.id;
    const other = await api(server.baseURL, path, { method: "PATCH", jar, json: { name: "Revised", expectedFieldId: current[2]!.fieldId, expectedFieldVersion: current[2]!.fieldVersion } });
    expect(other.status).toBe(200);
    await editor.locator(`[data-status-delete="${draft.id}"]`).click();
    await editor.locator("[data-status-replacement]").selectOption(pending.id);
    await submit.click();
    await editor.locator("[role=alert] button").click();
    await expect(editor.locator("[data-status-edit]").nth(2)).toContainText("Revised");
    expect((await read())?.statusId).toBe(draft.id);
    await page.setViewportSize({ width: 360, height: 760 });
    expect(await editor.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await editor.locator(`[data-status-delete="${draft.id}"]`).click();
    await submit.click();
    await expect(editor.locator("[data-status-replacement]")).toHaveValue("");
    await editor.locator("[data-status-replacement]").selectOption(pending.id);
    await submit.click();
    await expect(editor.locator("[data-status-edit]")).toHaveCount(4);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(cell).toHaveText("Pending");
    expect(await read()).toMatchObject({ statusId: pending.id, completedAt: null });
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=board");
    const column = page.locator(`[data-board-column="${pending.id}"]`);
    await expect(column).toContainText(task.title);
    await expect(column.locator("h2")).toHaveAttribute("data-choice-color", pending.color!);
    await expect(page.locator(`[data-board-column="${draft.id}"]`)).toHaveCount(0);
  } finally { await server.close(); }
});

test("status edits reject stale deletes, invalid colors and invalid moves", async () => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "status-conflict");
    const project = await createProject(server, jar, ws.id, "Review");
    const stages = () => server.db.uow.run(repos => repos.statuses.listByProject(project.id));
    const before = await stages();
    const root = "/api/v1/projects/" + project.id + "/statuses";
    const path = root + "/" + before[0]!.id;
    const expectedFieldVersion = before[0]!.fieldVersion;
    expect(project.statuses.map(s => s.fieldVersion)).toEqual(before.map(s => s.fieldVersion));
    const patch = (json: Record<string, unknown>) => api(server.baseURL, path, { jar, method: "PATCH", json });
    // A reassigned status role can retain its status IDs and have the same
    // version number as the previous field. The field identity must match too.
    const other = await createProject(server, jar, ws.id, "Other");
    const stale = { expectedFieldId: other.statusFieldId, expectedFieldVersion };
    expect((await patch({ ...stale, moveToIndex: 1 })).status).toBe(409);
    expect((await api(server.baseURL, path, { jar, method: "DELETE", json: stale })).status).toBe(409);
    expect((await api(server.baseURL, root, { jar, method: "POST",
      json: { expectedFieldId: null, name: "Stale", category: "todo" } })).status).toBe(409);
    expect(await stages()).toEqual(before);
    const displayed = { expectedFieldId: before[0]!.fieldId, expectedFieldVersion };
    expect((await patch({ color: "purple", expectedFieldVersion })).status).toBe(400);
    expect((await patch({ color: "purple", expectedFieldId: displayed.expectedFieldId })).status).toBe(400);
    expect((await patch({ ...displayed, color: "invalid" })).status).toBe(400);
    expect((await patch({ ...displayed, moveToIndex: before.length })).status).toBe(400);
    expect((await patch({ ...displayed, moveToIndex: 1, position: 2 })).status).toBe(400);
    expect((await patch({ ...displayed, color: "purple" })).status).toBe(200);
    expect((await patch({ ...displayed, name: "Lost update" })).status).toBe(409);
    expect((await api(server.baseURL, path, { jar, method: "DELETE", json: displayed })).status).toBe(409);
    expect((await stages())[0]).toMatchObject({ id: before[0]!.id, color: "purple", name: before[0]!.name });
  } finally { await server.close(); }
});

test("members can select a status but cannot change the option definitions", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "status-members");
    const project = await createProject(server, jar, ws.id, "Review");
    const task = await createTask(server, jar, project.id, { title: "Check" });
    const member = await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    const path = "/api/v1/projects/" + project.id + "/statuses/" + project.statuses[0]!.id;
    const denied = await api(server.baseURL, path, { jar: member, method: "PATCH", json: { color: "blue" } });
    expect(denied.status).toBe(403);
    const login = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email: MEMBER_EMAIL, password: USER_PASSWORD },
    });
    expect(login.ok()).toBe(true);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list");
    await page.locator("[data-column-button=status]").click();
    await expect(page.locator("[data-column-menu=status]")).toBeVisible();
    await expect(page.locator("[data-column-menu=status] [data-column-action=edit]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.locator(`[data-inline-edit-status="${task.id}"]`).click();
    const inline = page.locator(`[data-inline-status-select="${task.id}"]`);
    await expect(inline.locator("option")).toHaveCount(project.statuses.length + 1);
    await inline.selectOption(project.statuses[1]!.id);
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.statusId).toBe(project.statuses[1]!.id);
  } finally { await server.close(); }
});

test("Back to another project dismisses its predecessor's status editor", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "status-navigation");
    const first = await createProject(server, jar, ws.id, "First");
    const second = await createProject(server, jar, ws.id, "Second");
    await createTask(server, jar, first.id, { title: "A" });
    await createTask(server, jar, second.id, { title: "B" });
    await login(server, page);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + first.id + "&view=list");
    await page.locator(`[data-project-id="${second.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(second.id));
    await page.locator("[data-column-button=status]").click();
    await page.locator("[data-column-menu=status] [data-column-action=edit]").click();
    const editor = page.locator(`[data-status-editor="${second.id}"]`);
    await editor.locator("[data-status-add]").click();
    await editor.locator("[data-status-name]").fill("Only for second");
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(first.id));
    await expect(editor).toHaveCount(0);
    await page.locator("[data-column-button=status]").click();
    await page.locator("[data-column-menu=status] [data-column-action=edit]").click();
    await expect(page.locator("[data-status-editor]")).toHaveAttribute("data-status-editor", first.id);
  } finally { await server.close(); }
});

test("deleting a task's selected status preserves the title being autosaved", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "status-autosave");
    const project = await createProject(server, jar, ws.id, "Review");
    const current = project.statuses[0]!.id;
    const task = await createTask(server, jar, project.id, { title: "Before", statusId: current });
    await login(server, page);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list&task=" + task.id);
    const title = page.locator("[data-task-pane-title]");
    await expect(title).toHaveValue(task.title);
    // Keep the debounce timer pending until the definition edit has completed.
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 1000);
    await title.fill("New title");
    await page.locator("[data-task-pane-status]").click();
    await page.locator("[data-status-action=manage]").click();
    const editor = page.locator("[data-status-editor]");
    await editor.locator(`[data-status-delete="${current}"]`).click();
    await editor.locator("[data-status-replacement]").selectOption("none");
    await editor.locator("[data-status-submit]").click();
    await expect(editor.locator("[data-status-edit]")).toHaveCount(2);
    await page.clock.resume();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await getTask(server, jar, task.id)).task).toMatchObject({
      title: "New title", statusId: null, completedAt: null,
    });
    await expect(title).toHaveValue("New title");
    await expect(page.locator("[data-task-pane-status]")).toHaveValue("");
  } finally { await server.close(); }
});

test("settings reopens the latest field after a color-only edit", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "status-settings");
    const project = await createProject(server, jar, ws.id, "Review");
    await login(server, page);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=settings");
    await page.locator("[data-settings-category=admin]").click();
    const editor = page.locator("[data-status-editor]");
    const edit = editor.locator(`[data-status-edit="${project.statuses[0]!.id}"]`);
    const open = page.locator("[data-project-status-edit]");
    await open.click();
    await edit.click();
    await editor.locator("select[data-cf-color]").selectOption("blue");
    await editor.locator("[data-status-submit]").click();
    await expect(edit.locator("[data-cf-color=blue]")).toBeVisible();
    await page.keyboard.press("Escape");
    await open.click();
    await edit.click();
    await expect(editor.locator("select[data-cf-color]")).toHaveValue("blue");
    await editor.locator("[data-status-name]").fill("Planning");
    await editor.locator("[data-status-submit]").click();
    await expect(edit).toHaveText(/Planning/);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-project-status-row]").first()).toContainText("Planning");
  } finally { await server.close(); }
});

test("a delayed successful edit does not overwrite a newer status already delivered by realtime", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "status-realtime");
    const project = await createProject(server, jar, ws.id, "Review");
    const status = project.statuses[0]!;
    const task = await createTask(server, jar, project.id, { title: "Review", statusId: status.id });
    await login(server, page);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list");
    const cell = page.locator(`[data-inline-edit-status="${task.id}"]`);
    await expect(cell).toHaveText(status.name);
    const path = "/api/v1/projects/" + project.id + "/statuses/" + status.id;
    let committed = false;
    await page.route("**" + path, async route => {
      const response = await route.fetch();
      committed = response.ok();
      await gate;
      await route.fulfill({ response });
    });
    await page.locator("[data-column-button=status]").click();
    await page.locator("[data-column-menu=status] [data-column-action=edit]").click();
    const edit = page.locator(`[data-status-edit="${status.id}"]`);
    await edit.click();
    await page.locator("[data-status-name]").fill("First edit");
    await page.locator("[data-status-submit]").click();
    await expect.poll(() => committed).toBe(true);
    const latest = (await server.db.uow.run(r => r.statuses.listByProject(project.id))).find(s => s.id === status.id)!;
    const next = await api(server.baseURL, path, { jar, method: "PATCH", json: {
      name: "Latest edit", expectedFieldId: latest.fieldId, expectedFieldVersion: latest.fieldVersion,
    } });
    expect(next.status).toBe(200);
    await expect(cell).toHaveText("Latest edit");
    release();
    await expect(edit).toContainText("Latest edit");
    await page.keyboard.press("Escape");
    await expect(cell).toHaveText("Latest edit");
  } finally { release(); await server.close(); }
});
