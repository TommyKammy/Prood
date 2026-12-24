import { expect, test, type Page } from "@playwright/test";
import { changeStatusRole } from "@prood/persistence-common";
import type { CustomFieldDefinitionResponse, MeResponse, ProjectViewTabResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, VIEWER_EMAIL, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, getTask, inviteUser, patchTask, startE2EServer,
  type E2EServer,
} from "./helpers.js";

async function login(server: E2EServer, page: Page, viewer = false) {
  expect((await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
    headers: { origin: server.baseURL },
    data: viewer ? { email: VIEWER_EMAIL, password: USER_PASSWORD } : { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })).ok()).toBe(true);
}

async function setup(server: E2EServer, page: Page) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "board-axes");
  const project = await createProject(server, jar, ws.id, "Release");
  const root = "/api/v1/projects/" + project.id;
  const field = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
    jar, method: "POST", json: { name: "Status", fieldType: "single_select",
      options: [{ label: "Review" }, { label: "Ready" }] },
  })).data.field;
  const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
  const done = project.statuses.find(s => s.category === "done")!;
  const a = await createTask(server, jar, project.id, { title: "Prepare", statusId: done.id,
    dueOn: "2000-01-01", assigneeId: me, customFields: { [field.id]: field.options[0]!.id } });
  const b = await createTask(server, jar, project.id, { title: "Publish", statusId: null });
  expect((await patchTask(server, jar, b.id, { completedAt: new Date().toISOString(), expectedVersion: b.version })).status).toBe(200);
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=board&completion=all";
  const group = page.locator("[data-board-group-by]");
  const column = (key: string) => page.locator('[data-board-column="' + key + '"]');
  const views = () => server.db.uow.run(repos => repos.projectViewTabs.listByProject(project.id));
  const createView = async (layout: object) => {
    const result = await api<ProjectViewTabResponse>(server.baseURL, root + "/views", {
      jar, method: "POST", json: { name: "Workflow", viewKind: "board", layout },
    });
    expect(result.status).toBe(201);
    return result.data.tab;
  };
  await login(server, page);
  return { jar, ws, root, project, me, a, b, done, field, url, group, column, views, createView };
}

test("save a temporary board and change its axis independently of task data and other views", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, a, b, done, me, project, field, url, group, column, views } = await setup(server, page);
    await page.goto(url);
    await expect(group).toHaveValue("status");
    await expect(column(done.id)).toContainText(a.title);
    await group.selectOption("completion");
    await expect(column("incomplete")).toContainText(a.title);
    await expect(column("completed")).toContainText(b.title);
    expect(await views()).toHaveLength(0);
    await page.click("[data-board-save-view]");
    await expect(page.locator("[data-view-tab-kind-select]")).toHaveValue("board");
    await expect(page.locator("[data-view-tab-name-input]")).toBeFocused({ timeout: 2500 });
    await page.fill("[data-view-tab-name-input]", "By completion");
    // A slow reload of the tab list must not leave the built-in board selected.
    const listPath = "**/projects/" + project.id + "/views";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(listPath, async route => {
      if (route.request().method() === "GET") await gate;
      await route.continue();
    });
    try {
      await page.click("[data-view-tab-submit]");
      await expect(page).toHaveURL(/viewTab=vtb_/);
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
    }
    await page.reload();
    await expect(group).toHaveValue("completion");
    const layout = async () => (await views())[0]?.layout;
    await expect.poll(layout).toMatchObject({ groupBy: "completion" });
    for (const axis of ["assignee", "due", "none"] as const) {
      await group.selectOption(axis);
      await expect.poll(layout).toMatchObject({ groupBy: axis, groupByFieldId: null });
      await expect(column(axis === "assignee" ? me : axis === "due" ? "overdue" : "all")).toContainText(a.title);
      await expect(column(axis === "assignee" ? "unassigned" : axis === "due" ? "none" : "all")).toContainText(b.title);
      await expect(page.locator("[data-board-card][draggable=true], [data-board-quick-add]")).toHaveCount(0);
    }
    await group.selectOption("cf:" + field.id);
    await expect(column("cf:" + field.options[0]!.id)).toContainText(a.title);
    await expect.poll(layout).toMatchObject({ groupBy: "custom_field", groupByFieldId: field.id });
    await page.reload();
    await expect(group).toHaveValue("cf:" + field.id);
    await group.selectOption("status");
    await expect.poll(layout).toMatchObject({ groupBy: "custom_field", groupByFieldId: project.statusFieldId });
    await page.reload();
    await expect(group).toHaveValue("status");
    await expect(column(done.id)).toContainText(a.title);
    await page.click("[data-builtin-view-tab=board]");
    await group.selectOption("due");
    await page.click("[data-custom-view-tab]");
    await expect(group).toHaveValue("status");
    expect((await getTask(server, jar, a.id)).task).toMatchObject({
      version: a.version, completedAt: null, assigneeId: me, statusId: done.id, dueOn: a.dueOn, customFields: a.customFields,
    });
  } finally { await page.close(); await server.close(); }
});

test("missing saved field never falls through to another field, including at 390px", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { field, url, group, column, views, createView } = await setup(server, page);
    const tab = await createView({ groupBy: "custom_field", groupByFieldId: field.id, boardCardFields: [field.id] });
    await server.db.kysely.updateTable("custom_field_definitions").set({ deleted_at: new Date().toISOString() })
      .where("id", "=", field.id).execute();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + "&viewTab=" + tab.id);
    await expect(group).toHaveValue("missing");
    await expect(page.locator(".prood-board [role=status]").filter({ hasText: /unavailable|見つかりません/ })).toBeVisible();
    await expect(column("all").locator("[data-board-card]")).toHaveCount(2);
    await expect(page.locator("[data-board-card][draggable=true]")).toHaveCount(0);
    expect((await views())[0]!.version).toBe(tab.version);
    const bounds = await group.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    await group.press("s");
    await expect(group).toHaveValue("section");
    await expect(group).toBeFocused({ timeout: 2500 });
    await expect.poll(async () => (await views())[0]!.layout.groupBy).toBe("section");
    expect((await views())[0]!.layout.boardCardFields).toEqual([field.id]);
    await server.db.kysely.updateTable("custom_field_definitions").set({ deleted_at: null })
      .where("id", "=", field.id).execute();
    await page.reload();
    await expect(page.locator("[data-board-cf-badge]").first()).toBeVisible();
  } finally { await page.close(); await server.close(); }
});

test("legacy status, stale tab conflict and viewer changes never overwrite a newer grouping", async ({ page, browser }) => {
  const server = await startE2EServer();
  const viewer = await browser.newPage();
  try {
    const { jar, ws, root, url, group, views, createView } = await setup(server, page);
    const tab = await createView({ groupBy: "status" });
    const tabUrl = url + "&viewTab=" + tab.id;
    await page.goto(tabUrl);
    await expect(group).toHaveValue("status");
    const path = root + "/views/" + tab.id;
    await page.route("**" + path, async route => {
      const other = await api(server.baseURL, path, { jar, method: "PATCH",
        json: { layout: { groupBy: "due" }, expectedVersion: tab.version } });
      expect(other.status).toBe(200);
      await route.continue();
    }, { times: 1 });
    await group.selectOption("assignee");
    await expect(page.locator("[data-view-tabs-error]")).toBeVisible();
    await expect(group).toHaveValue("due");
    await inviteUser(server, jar, ws.id, VIEWER_EMAIL, "viewer");
    await login(server, viewer, true);
    await viewer.goto(tabUrl);
    const preview = viewer.locator("[data-board-group-by]");
    await expect(preview).toHaveValue("due");
    await preview.selectOption("completion");
    await expect(preview).toHaveValue("completion");
    await expect(viewer.locator("[data-board-save-view], [data-board-card][draggable=true]")).toHaveCount(0);
    expect((await views())[0]!.layout.groupBy).toBe("due");
    await viewer.reload();
    await expect(preview).toHaveValue("due");
  } finally { await viewer.close(); await page.close(); await server.close(); }
});

test("a failed field load retains saved card fields and retries without a layout write", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { field, root, url, group, views, createView } = await setup(server, page);
    const tab = await createView({ groupBy: "custom_field", groupByFieldId: field.id, boardCardFields: [field.id] });
    const endpoint = "**" + root + "/custom-fields*";
    await page.route(endpoint, route => route.fulfill({ status: 503, json: {} }));
    await page.goto(url + "&viewTab=" + tab.id);
    await expect(page.locator("[data-board-retry-fields]")).toBeVisible();
    await expect(group).toHaveValue("missing");
    await page.unroute(endpoint);
    await page.click("[data-board-retry-fields]");
    await expect(group).toHaveValue("cf:" + field.id);
    await expect(page.locator("[data-board-cf-badge]").first()).toBeVisible();
    expect((await views())[0]).toMatchObject({ version: tab.version, layout: tab.layout });
  } finally { await page.close(); await server.close(); }
});

test("a project without sections or workflow defaults to completion and keeps detached values", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, done, project, url, group, column, createView } = await setup(server, page);
    const tab = await createView({ groupBy: "status" });
    const field = await server.db.kysely.selectFrom("custom_field_definitions").selectAll()
      .where("id", "=", project.statusFieldId!).executeTakeFirstOrThrow();
    await changeStatusRole(server.db, { projectId: project.id, fieldId: null,
      expectedFieldId: field.id, expectedVersion: field.version, releasedName: "Previous stages" });
    await page.goto(url);
    await expect(group).toHaveValue("completion");
    await expect(group.locator('option[value="status"]')).toHaveCount(0);
    await expect(column("incomplete")).toContainText(a.title);
    await page.goto(url + "&viewTab=" + tab.id);
    await expect(group).toHaveValue("cf:" + field.id);
    await expect(column("cf:" + done.optionId)).toContainText(a.title);
  } finally { await page.close(); await server.close(); }
});

test("cancelled board save discards the default flag and switching tabs closes the form", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, group } = await setup(server, page);
    await page.goto(url);
    await group.selectOption("due");
    await page.click("[data-board-save-view]");
    await page.fill("[data-view-tab-name-input]", "Temporary");
    await page.check("[data-view-tab-default]");
    await page.click("[data-view-tab-form] button[type=button]");
    await page.click("[data-board-save-view]");
    await expect(page.locator("[data-view-tab-default]")).not.toBeChecked();
    await page.click("[data-builtin-view-tab=list]");
    await expect(page.locator("[data-view-tab-form]")).toHaveCount(0);
  } finally { await page.close(); await server.close(); }
});

test("a grouping change during conflict recovery cannot overwrite a newer layout", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { jar, root, field, group, url, createView, views } = await setup(server, page);
    const tab = await createView({ groupBy: "completion" });
    await page.goto(url + "&viewTab=" + tab.id);
    await expect(group).toHaveValue("completion");
    const path = root + "/views/" + tab.id;
    const latest = { groupBy: "due", boardCardFields: [field.id], showEmptyGroups: false };
    await page.route("**" + root + "/views", async route => {
      await gate;
      await route.continue();
    });
    await page.route("**" + path, async route => {
      const other = await api(server.baseURL, path, { jar, method: "PATCH",
        json: { layout: latest, expectedVersion: tab.version } });
      expect(other.status).toBe(200);
      await route.continue();
    }, { times: 1 });
    const reload = page.waitForRequest("**" + root + "/views");
    await group.selectOption("assignee");
    await reload;
    await expect(group).toBeDisabled();
    await expect(page.locator("[data-board-show-empty-groups]")).toBeDisabled();
    release();
    await expect(group).toBeEnabled();
    await expect(group).toHaveValue("due");
    await expect(page.locator("[data-board-cf-badge]").first()).toBeVisible();
    expect((await views())[0]).toMatchObject({ version: tab.version + 1, layout: latest });
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await server.close();
  }
});

test("user field headings and badges resolve delayed member names without replacing an open editor", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { jar, me, root, project, url, column, createView } = await setup(server, page);
    const reviewer = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Reviewer", fieldType: "user" },
    })).data.field;
    const task = await createTask(server, jar, project.id, { title: "Check", customFields: { [reviewer.id]: me } });
    const tab = await createView({ groupBy: "custom_field", groupByFieldId: reviewer.id, boardCardFields: [reviewer.id] });
    await page.route("**" + root + "/members", async route => {
      await gate;
      await route.continue();
    });
    await page.goto(url + "&viewTab=" + tab.id);
    const mine = column("cf:" + me);
    await mine.locator("[data-board-edit]").click();
    const date = page.locator('[data-board-due="' + task.id + '"]');
    await date.fill("2032-01-02");
    release();
    await expect(mine.locator("h2")).toHaveText("E2E Admin");
    await expect(mine.locator("[data-board-cf-badge]")).toHaveText("Reviewer: E2E Admin");
    await expect(date).toHaveValue("2032-01-02");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await server.close();
  }
});

test("a multi-select task has an independent copy target in each column", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, root, project, url, group } = await setup(server, page);
    const tags = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Tags", fieldType: "multi_select",
        options: [{ label: "Design" }, { label: "Release" }] },
    })).data.field;
    const task = await createTask(server, jar, project.id, {
      title: "Review", customFields: { [tags.id]: tags.options.map(option => option.id) },
    });
    await page.goto(url);
    await group.selectOption("cf:" + tags.id);
    const cards = page.locator('[data-board-card="' + task.id + '"]');
    await expect(cards).toHaveCount(2);
    const targets = await cards.locator("[commandfor]").evaluateAll(buttons =>
      buttons.map(button => button.getAttribute("commandfor")));
    expect(new Set(targets).size).toBe(2);
    for (const target of targets) await expect(cards.locator('[id="' + target + '"]')).toHaveText(task.id);
  } finally { await page.close(); await server.close(); }
});
