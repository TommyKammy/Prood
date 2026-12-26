import { expect, test, type Locator, type Page } from "@playwright/test";
import type { CustomFieldDefinitionResponse, TaskResponse } from "@prood/contracts";
import { api, createTask, getTask, patchTask, startE2EServer } from "./helpers.js";
import { setupBoard } from "./phase32-board.js";

const card = (column: Locator, id: string) => column.locator('[data-board-card="' + id + '"]');

async function quickAdd(page: Page, column: Locator, title: string) {
  const response = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/tasks"));
  const input = column.locator("[data-board-quick-add-input]");
  await input.fill(title);
  await input.press("Enter");
  const res = await response;
  expect(res.status()).toBe(201);
  const task = (await res.json() as TaskResponse).task;
  await expect(card(column, task.id)).toBeVisible();
  await expect(input).toHaveValue("");
  return task;
}

test("completion drag and initial values never change the workflow or the display-only row", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, b, jar, done, me, url, group, column, createView, views } = await setupBoard(server, page);
    const tab = await createView({ groupBy: "completion" });
    await page.goto(url + "&viewTab=" + tab.id);
    const rows = page.locator("[data-board-subgroup-by]");
    await rows.selectOption("assignee");
    await expect.poll(async () => (await views())[0]?.layout.subGroupBy).toBe("assignee");
    // A persisted layout can still be redrawing the board via the view refresh.
    // Start the gesture on the saved layout, with both subgroup cards mounted.
    await page.reload();
    await expect(rows).toHaveValue("assignee");
    const source = card(column("incomplete").locator(`[data-board-subgroup="incomplete:${me}"]`), a.id);
    const target = card(column("completed").locator('[data-board-subgroup="completed:unassigned"]'), b.id);
    await expect(source).toBeVisible();
    await expect(target).toBeVisible();
    await source.dragTo(target);
    await expect(card(column("completed"), a.id)).toBeVisible();
    const saved = (await getTask(server, jar, a.id)).task;
    expect(saved).toMatchObject({ assigneeId: me, statusId: done.id, completedAt: expect.any(String) });
    await page.locator("[data-completion-action]").click();
    await expect(card(column("incomplete"), a.id)).toBeVisible();
    const created = await quickAdd(page, column("completed"), "Born complete");
    expect(created.completedAt).toBe(created.createdAt);
    expect(created.assigneeId).toBeNull();
    await page.reload();
    await expect(rows).toHaveValue("assignee");
    await expect(card(column("completed"), created.id)).toBeVisible();
    await group.selectOption("assignee");
    await expect(rows).toHaveValue("none");
    await rows.selectOption("completion");
    const assigned = await quickAdd(page, column(me), "Assigned at creation");
    expect(assigned).toMatchObject({ assigneeId: me, completedAt: null });
    await card(column(me), assigned.id).dragTo(card(column("unassigned"), b.id));
    await expect(card(column("unassigned"), assigned.id)).toBeVisible();
    expect((await getTask(server, jar, assigned.id)).task).toMatchObject({ assigneeId: null, completedAt: null });
  } finally { await page.close(); await server.close(); }
});

test("distinct custom axes survive reload and multi-select moves replace only the source option", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, root, project, field, url, column, createView, views } = await setupBoard(server, page);
    const tags = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Tags", fieldType: "multi_select",
        options: [{ label: "Red" }, { label: "Blue" }, { label: "Green" }] },
    })).data.field;
    const [red, blue, green] = tags.options.map(o => o.id);
    const first = field.options[0]!.id;
    const task = await createTask(server, jar, project.id, { title: "Retain blue",
      customFields: { [tags.id]: [red, blue], [field.id]: first } });
    const tab = await createView({ groupBy: "custom_field", groupByFieldId: tags.id });
    await page.goto(url + "&viewTab=" + tab.id);
    const rows = page.locator("[data-board-subgroup-by]");
    await expect(rows.locator('[value="cf:' + tags.id + '"]')).toBeDisabled();
    await rows.selectOption("cf:" + field.id);
    await expect.poll(async () => (await views())[0]?.layout).toMatchObject({
      groupByFieldId: tags.id, subGroupBy: "custom_field", subGroupByFieldId: field.id,
    });
    await page.reload();
    await expect(rows).toHaveValue("cf:" + field.id);
    await expect(column("cf:" + red).locator("[data-board-subgroup]")).toContainText("Review");
    const values = async () => (await getTask(server, jar, task.id)).task?.customFields;
    await card(column("cf:" + red), task.id).dragTo(column("cf:" + green));
    await expect(card(column("cf:" + green), task.id)).toBeVisible();
    expect(await values()).toMatchObject({ [field.id]: first, [tags.id]: expect.arrayContaining([blue, green]) });
    await expect(card(column("cf:" + red), task.id)).toHaveCount(0);
    await card(column("cf:" + green), task.id).dragTo(column("cf:__unset__"));
    await expect.poll(values).toMatchObject({ [field.id]: first, [tags.id]: [blue] });
    await expect(card(column("cf:" + blue), task.id)).toBeVisible();
    const added = await quickAdd(page, column("cf:" + red), "One tag");
    expect(added.customFields).toMatchObject({ [tags.id]: [red] });
    await rows.selectOption("status");
    await expect.poll(async () => (await views())[0]?.layout.subGroupByFieldId).toBe(project.statusFieldId);
    await page.reload();
    await expect(rows).toHaveValue("status");
  } finally { await page.close(); await server.close(); }
});

test("keyboard moves under an assignee filter can be undone without reordering", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, jar, me, url, column, group } = await setupBoard(server, page);
    const reorders: string[] = [];
    page.on("request", request => { if (request.url().endsWith("/reorder")) reorders.push(request.url()); });
    await page.goto(url + "&assignee=" + me);
    await group.selectOption("assignee");
    const mine = card(column(me), a.id);
    await mine.locator("[data-board-card-menu]").press("Enter");
    const move = mine.locator("[data-board-move-column]");
    await move.focus();
    await expect(move).toBeFocused();
    // Reproduce a background redraw between closing the menu and the PATCH.
    const trigger = mine.locator("[data-board-card-menu]");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/tasks/" + a.id, async route => {
      if (route.request().method() === "PATCH") await gate;
      await route.continue();
    });
    const pending = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith("/tasks/" + a.id));
    try {
      await move.press("u");
      await pending;
      await trigger.evaluate(node => node.classList.add("before-move-refresh"));
      await page.evaluate(() => window.dispatchEvent(new Event("prood:preferences-refresh")));
      await expect(trigger).not.toHaveClass(/before-move-refresh/);
      await expect(trigger).toBeFocused();
    } finally {
      release();
    }
    await expect(mine).toHaveCount(0);
    expect((await getTask(server, jar, a.id)).task?.assigneeId).toBeNull();
    await expect(page.locator("[data-completion-action]")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(mine).toBeVisible();
    expect((await getTask(server, jar, a.id)).task?.assigneeId).toBe(me);
    expect(reorders).toEqual([]);
  } finally { await page.close(); await server.close(); }
});

test("a stale drag cannot replace a newer assignment", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, jar, me, url, group, column } = await setupBoard(server, page);
    await page.goto(url);
    await group.selectOption("assignee");
    await page.route("**/api/v1/tasks/" + a.id, async route => {
      const changed = await patchTask(server, jar, a.id, { title: "Concurrent", expectedVersion: a.version });
      expect(changed.status).toBe(200);
      await route.continue();
    }, { times: 1 });
    const rejected = page.waitForResponse(r => r.url().endsWith("/tasks/" + a.id) && r.status() === 409);
    await card(column(me), a.id).dragTo(column("unassigned"));
    await rejected;
    await expect(card(column(me), a.id)).toContainText("Concurrent");
    expect((await getTask(server, jar, a.id)).task?.assigneeId).toBe(me);
    await expect(page.locator("[data-completion-action]")).toHaveCount(0);
  } finally { await page.close(); await server.close(); }
});

test("required checkbox columns preserve false, prevent clearing and never submit an unset draft", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, jar, root, url, column, group } = await setupBoard(server, page);
    const flag = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Billable", fieldType: "boolean", required: true },
    })).data.field;
    await page.goto(url);
    await group.selectOption("cf:" + flag.id);
    const unset = column("cf:__unset__");
    await expect(unset.locator("[data-board-quick-add]")).toHaveCount(0);
    await card(unset, a.id).dragTo(column("cf:false"));
    await expect(card(column("cf:false"), a.id)).toBeVisible();
    await expect(page.locator("[data-completion-toast]")).toBeVisible();
    expect(await page.locator("[data-completion-action]").count()).toBe(0);
    const task = await quickAdd(page, column("cf:false"), "Not billable");
    expect(task.customFields?.[flag.id]).toBe(false);
    const original = card(column("cf:false"), task.id);
    await original.dragTo(unset);
    await expect(page.locator("[data-board-error]")).toBeVisible();
    expect((await getTask(server, jar, task.id)).task?.version).toBe(task.version);
    await original.dragTo(column("cf:true"));
    await expect(card(column("cf:true"), task.id)).toBeVisible();
    expect((await getTask(server, jar, task.id)).task?.customFields?.[flag.id]).toBe(true);
  } finally { await page.close(); await server.close(); }
});

test("creation validates completion and idempotency includes the initial completion state", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { root, jar, done } = await setupBoard(server, page);
    const create = (completed: unknown) => api<TaskResponse>(server.baseURL, root + "/tasks", {
      jar, method: "POST", json: { title: "Snapshot", idempotencyKey: "c2-create-unique", completed, statusId: done.id },
    });
    expect((await create("false")).status).toBe(400);
    const first = await create(true);
    expect(first.status).toBe(201);
    expect(first.data.task).toMatchObject({ completedAt: first.data.task.createdAt, statusId: done.id });
    const again = await create(true);
    expect(again.status).toBe(200);
    expect(again.data.task.id).toBe(first.data.task.id);
    expect((await create(false)).status).toBe(409);
  } finally { await page.close(); await server.close(); }
});

test("temporarily removed row fields are preserved without falling through to another field", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, field, createView, views, group } = await setupBoard(server, page);
    const tab = await createView({ groupBy: "completion", subGroupBy: "custom_field", subGroupByFieldId: field.id });
    const remove = (at: string | null) => server.db.kysely.updateTable("custom_field_definitions")
      .set({ deleted_at: at }).where("id", "=", field.id).execute();
    await remove(new Date().toISOString());
    await page.goto(url + "&viewTab=" + tab.id);
    const rows = page.locator("[data-board-subgroup-by]");
    await expect(rows).toHaveValue("missing");
    await expect(page.locator("[data-board-card]")).toHaveCount(2);
    await group.selectOption("assignee");
    await expect.poll(async () => (await views())[0]?.layout).toMatchObject({
      groupBy: "assignee", subGroupBy: "custom_field", subGroupByFieldId: field.id,
    });
    await remove(null);
    await page.reload();
    await expect(rows).toHaveValue("cf:" + field.id);
    await expect(page.locator("[data-board-subgroup]").filter({ hasText: "Review" })).toHaveCount(1);
  } finally { await page.close(); await server.close(); }
});

test("mobile user columns include members with no cards, and a status row remains display-only", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, root, url, me, column, group, a } = await setupBoard(server, page);
    const field = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Reviewer", fieldType: "user" },
    })).data.field;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url);
    await group.selectOption("cf:" + field.id);
    const rows = page.locator("[data-board-subgroup-by]");
    await rows.selectOption("status");
    const rect = await rows.boundingBox();
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(390);
    const mine = column("cf:" + me);
    await expect(mine.locator("h2")).toHaveText("E2E Admin");
    const created = await quickAdd(page, mine, "Reviewer specified");
    expect(created.customFields?.[field.id]).toBe(me);
    expect(created.assigneeId).toBeNull();
    const initial = card(column("cf:__unset__"), a.id);
    await initial.locator("[data-board-card-menu]").click();
    await initial.locator("[data-board-move-column]").selectOption("cf:" + me);
    await expect(card(mine, a.id)).toBeVisible();
    expect((await getTask(server, jar, a.id)).task).toMatchObject({
      statusId: a.statusId, assigneeId: a.assigneeId, customFields: { [field.id]: me },
    });
  } finally { await page.close(); await server.close(); }
});

test("replacing a missing column preserves the still available row setting", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, field, createView, views, group } = await setupBoard(server, page);
    const tab = await createView({ groupBy: "custom_field", groupByFieldId: field.id, subGroupBy: "completion" });
    await server.db.kysely.updateTable("custom_field_definitions")
      .set({ deleted_at: new Date().toISOString() }).where("id", "=", field.id).execute();
    await page.goto(url + "&viewTab=" + tab.id);
    await expect(group).toHaveValue("missing");
    await group.selectOption("assignee");
    await expect.poll(async () => (await views())[0]?.layout.groupBy).toBe("assignee");
    expect((await views())[0]?.layout.subGroupBy).toBe("completion");
    await page.reload();
    await expect(page.locator("[data-board-subgroup-by]")).toHaveValue("completion");
    await expect(page.locator("[data-board-subgroup]")).toHaveCount(2);
  } finally { await page.close(); await server.close(); }
});

test("quick add drafts are local to a board tab and survive a delayed save of the same title", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const { url, group, column, createView, root } = await setupBoard(server, page);
    await createView({ groupBy: "completion" });
    await page.goto(url);
    await group.selectOption("completion");
    const input = column("incomplete").locator("[data-board-quick-add-input]");
    await input.fill("Personal");
    await page.click("[data-custom-view-tab]");
    await expect(group).toHaveValue("completion");
    expect(await input.inputValue()).toBe("");
    await page.route("**" + root + "/tasks", async route => {
      if (route.request().method() === "POST") await hold;
      await route.continue();
    });
    await input.fill("Repeat");
    const submitted = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/tasks"));
    await input.press("Enter");
    await submitted;
    await input.clear();
    await input.fill("Repeat");
    release();
    await expect(column("incomplete").locator("[data-board-card]").filter({ hasText: "Repeat" })).toBeVisible();
    await expect(input).toHaveValue("Repeat");
    await page.click("[data-builtin-view-tab=board]");
    await group.selectOption("completion");
    await expect(input).toHaveValue("Personal");
    await page.click("[data-custom-view-tab]");
    await expect(input).toHaveValue("Repeat");
  } finally { release(); await page.close(); await server.close(); }
});

test("reorder uses the dragged occurrence and its own row neighbors for multi-select rows", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  try {
    const { url, jar, root, project, done, column, createView } = await setupBoard(server, page);
    const tags = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Tags", fieldType: "multi_select",
        options: [{ label: "Red" }, { label: "Blue" }] },
    })).data.field;
    const [red, blue] = tags.options.map(o => o.id);
    const add = (title: string, values: string[]) => createTask(server, jar, project.id,
      { title, statusId: done.id, customFields: { [tags.id]: values } });
    const first = await add("Only red", [red!]);
    const second = await add("Only blue", [blue!]);
    const both = await add("Shared", [red!, blue!]);
    const tab = await createView({ groupBy: "status", subGroupBy: "custom_field", subGroupByFieldId: tags.id });
    // A late SSE cursor refreshes the workspace after the board becomes interactive.
    await page.route("**/workspaces/*/events*", async route => {
      await ready;
      await route.continue();
    });
    await page.goto(url + "&viewTab=" + tab.id);
    const row = (id: string) => column(done.id).locator('[data-board-subgroup$=":cf:' + id + '"]');
    const requests: unknown[] = [];
    page.on("request", req => { if (req.url().endsWith("/reorder")) requests.push(req.postDataJSON()); });
    const blueCards = row(blue!).locator("[data-board-card]");
    await expect(blueCards.first()).toHaveAttribute("data-board-card", second.id);
    const shared = card(row(blue!), both.id);
    await shared.dragTo(card(row(red!), first.id));
    await expect(shared).not.toHaveClass(/is-dragging/);
    expect(requests).toHaveLength(0);

    // Refresh with the mouse held down, before the card reaches the destination.
    await shared.hover();
    await page.mouse.down();
    const source = (await shared.boundingBox())!;
    await page.mouse.move(source.x + 20, source.y + 20, { steps: 4 });
    await expect(shared).toHaveClass(/is-dragging/);
    const refresh = page.waitForResponse("**" + root + "/tasks*", { timeout: 15_000 });
    release();
    await (await refresh).finished();
    const target = (await card(row(blue!), second.id).boundingBox())!;
    await page.mouse.move(target.x + 10, target.y + 5, { steps: 8 });
    await expect(shared).toHaveClass(/is-dragging/);
    const [saved] = await Promise.all([
      page.waitForResponse("**/tasks/" + both.id + "/reorder", { timeout: 15_000 }),
      page.mouse.up(),
    ]);
    expect(saved.ok()).toBe(true);
    expect(requests).toEqual([expect.objectContaining({ beforeTaskId: null, afterTaskId: second.id })]);
    await expect(blueCards.first()).toHaveAttribute("data-board-card", both.id);
    await page.reload();
    await expect(blueCards.first()).toHaveAttribute("data-board-card", both.id);
    await expect(card(row(red!), both.id)).toBeVisible();
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await server.close();
  }
});

test("a conflicted filtered move refreshes the board with the active filter", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, jar, me, url, group, column } = await setupBoard(server, page);
    await page.route("**/workspaces/*/events*", route => route.fulfill({
      contentType: "text/event-stream", body: "retry: 60000\n: waiting\n\n",
    }));
    await page.goto(url + "&assignee=" + me);
    await group.selectOption("assignee");
    await page.route("**/api/v1/tasks/" + a.id, async route => {
      const changed = await patchTask(server, jar, a.id, { assigneeId: null, expectedVersion: a.version });
      expect(changed.status).toBe(200);
      await route.continue();
    }, { times: 1 });
    const rejected = page.waitForResponse(r => r.url().endsWith("/tasks/" + a.id) && r.status() === 409);
    await card(column(me), a.id).dragTo(column("unassigned"));
    await rejected;
    await expect(page.locator("[data-board-card]")).toHaveCount(0);
    await expect(page.locator("[data-board-conflict]")).toBeVisible();
    await expect(group).toHaveValue("assignee");
  } finally { await page.close(); await server.close(); }
});

test("an archived single-select choice is not offered as an undo target", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, field, jar, root, url, column, group } = await setupBoard(server, page);
    const archived = await api(server.baseURL, root + "/custom-fields/" + field.id, {
      method: "PATCH", jar, json: { expectedVersion: field.version,
        options: field.options.map(({ id, label }, index) => ({ id, label, archived: index === 0 })) },
    });
    expect(archived.status).toBe(200);
    await page.goto(url);
    await group.selectOption("cf:" + field.id);
    const ready = column("cf:" + field.options[1]!.id);
    await card(column("cf:__unset__"), a.id).dragTo(ready);
    await expect(card(ready, a.id)).toBeVisible();
    await expect(page.locator("[data-completion-toast]")).toBeVisible();
    expect(await page.locator("[data-completion-action]").count()).toBe(0);
  } finally { await page.close(); await server.close(); }
});

test("a menu opened before member data arrives gains empty destinations without losing focus", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { a, me, jar, root, url, column, createView } = await setupBoard(server, page);
    const field = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Reviewer", fieldType: "user" },
    })).data.field;
    const tab = await createView({ groupBy: "custom_field", groupByFieldId: field.id });
    await page.route("**" + root + "/members", async route => { await gate; await route.continue(); });
    await page.goto(url + "&viewTab=" + tab.id);
    const original = card(column("cf:__unset__"), a.id);
    await original.locator("[data-board-card-menu]").press("Enter");
    const move = original.locator("[data-board-move-column]");
    await move.focus();
    release();
    await expect(column("cf:" + me)).toBeVisible();
    await expect(move).toBeFocused();
    expect(await move.locator("option").allTextContents()).toContain("E2E Admin");
    await move.selectOption("cf:" + me);
    await expect(card(column("cf:" + me), a.id)).toBeVisible();
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await server.close();
  }
});

test("section moves from the menu with rows use a versioned patch and can be undone", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, jar, root, url, column, createView } = await setupBoard(server, page);
    const { data: { section } } = await api<{ section: { id: string } }>(server.baseURL, root + "/sections",
      { method: "POST", jar, json: { name: "Next" } });
    const tab = await createView({ groupBy: "section", subGroupBy: "completion" });
    await page.goto(url + "&viewTab=" + tab.id);
    const original = card(column("none"), a.id);
    await original.locator("[data-board-card-menu]").press("Enter");
    const patch = page.waitForRequest(req => req.method() === "PATCH" && req.url().endsWith("/tasks/" + a.id));
    await original.locator("[data-board-move-column]").selectOption(section.id);
    expect((await patch).postDataJSON()).toEqual({ sectionId: section.id, expectedVersion: a.version });
    await expect(card(column(section.id), a.id)).toBeVisible();
    await page.locator("[data-completion-action]").click();
    await expect(original).toBeVisible();
    expect((await getTask(server, jar, a.id)).task).toMatchObject({
      sectionId: null, completedAt: null, statusId: a.statusId, sortOrder: a.sortOrder,
    });
  } finally { await page.close(); await server.close(); }
});
