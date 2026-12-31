import { fixtureWrite } from "../fixture-submission.js";
import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD,
  api, bootstrapAdmin, createProject, createTask, createWorkspace, getTask, startE2EServer,
} from "./helpers.js";

async function login(page: Page, url: string) {
  const response = await page.request.post(url + "/api/auth/sign-in/email", {
    headers: { origin: url },
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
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

test("personal section input survives a late project view response before Enter", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { project, url } = await setup(server);
    await login(page, server.baseURL);
    await page.route("**/projects/" + project.id + "/views", async route => {
      await gate;
      await route.continue();
    });
    await page.goto(url + "&view=my-tasks&myGroup=personal");
    await page.click(".prood-plan-panel summary");
    const input = page.locator(".prood-plan-panel input").last();
    await input.fill("Focus");
    // Synchronize with the actual shell redraw, not just the HTTP response.
    const original = await input.elementHandle();
    release();
    await original.waitForElementState("hidden", { timeout: 15_000 });
    await expect(input).toHaveValue("Focus");
    await expect(input).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".prood-my-group h2").filter({ hasText: "Focus" })).toHaveCount(1);
    await expect(input).toHaveValue("");
  } finally { release(); await server.close(); }
});

test("personal sections, due rules and cross-project calendar persist without task edits", async ({ page, browser }) => {
  const server = await startE2EServer();
  const other = await browser.newPage();
  try {
    const { jar, ws, project, url, me, today } = await setup(server);
    const second = await createProject(server, jar, ws.id, "Design");
    const a = await createTask(server, jar, project.id, { title: "Review", assigneeId: me, dueOn: today });
    const b = await createTask(server, jar, second.id, { title: "Undated", assigneeId: me });
    await login(page, server.baseURL);
    await page.goto(url + "&view=my-tasks&myGroup=personal");
    await page.click(".prood-plan-panel summary");
    for (const name of ["Focus", "Later"]) {
      const input = page.locator(".prood-plan-panel input").last();
      await input.fill(name);
      await input.press("Enter");
      await expect(page.locator(".prood-my-group h2").filter({ hasText: name })).toBeVisible();
    }
    await page.locator(".prood-plan-panel select").last().selectOption({ label: "Focus" });
    const picker = page.locator("[data-personal-task=" + a.id + "]");
    await expect(picker.locator("option:checked")).toHaveText("Focus");
    await picker.selectOption({ label: "Later" });
    await expect(page.locator(".prood-personal-sync")).toBeHidden();
    await login(other, server.baseURL);
    await other.goto(url + "&view=my-tasks&myGroup=personal");
    await expect(other.locator("[data-personal-task=" + a.id + "] option:checked")).toHaveText("Later");
    await other.selectOption("[data-my-action=group]", "calendar");
    await expect(other.locator('[data-plan-date="' + today + '"] [data-calendar-task]')).toHaveText("Review");
    await expect(other.locator("[data-plan-date=none] [data-calendar-task]")).toHaveText("Undated");
    await other.setViewportSize({ width: 390, height: 820 });
    expect(await other.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    for (const { id, version, dueOn, sortOrder } of [a, b]) {
      expect((await getTask(server, jar, id)).task).toMatchObject({ version, dueOn, sortOrder });
    }
  } finally { await other.close(); await server.close(); }
});

test("migrates saved searches once, syncs Home and exposes stale edits", async ({ page, browser }) => {
  const server = await startE2EServer();
  const other = await browser.newPage();
  try {
    const { ws, url, me } = await setup(server);
    const key = "prood:search:" + me + ":" + ws.id;
    await login(page, server.baseURL);
    await page.addInitScript(k => {
      if (!localStorage.getItem(k + ":sync")) localStorage.setItem(k, JSON.stringify([{
        name: "Legacy", query: "Launch", filter: "all", project: "", assignee: "", due: "", completion: "",
      }]));
    }, key);
    await page.goto(url + "&view=home");
    await page.click(".prood-home-settings summary");
    await page.check("[data-widget-toggle=search]");
    await page.click("[data-widget-up=search]");
    await expect(page.locator(".prood-personal-sync")).toBeHidden();
    await login(other, server.baseURL);
    await other.goto(url + "&view=home");
    await expect(other.locator("[data-widget=search] button")).toHaveText(["Legacy"]);
    await expect(other.locator("[data-widget]").nth(5)).toHaveAttribute("data-widget", "search");
    await other.click("[data-widget=search] button");
    await expect(other.locator("[data-search-input]")).toHaveValue("Launch");
    await other.keyboard.press("Escape");
    await other.click(".prood-home-settings summary");
    await other.check("[data-widget-toggle=load]");
    await expect(other.locator("[data-widget=load] button")).toContainText("· 0");
    await expect(other.locator(".prood-personal-sync")).toBeHidden();
    await page.click("[data-widget-reset]");
    await expect(page.locator(".prood-personal-sync button")).toHaveCount(2);
    await page.locator(".prood-personal-sync button").first().click();
    await expect(page.locator("[data-widget=load]")).toBeVisible();
    await page.reload();
    await expect(page.locator("[data-widget=search] button")).toHaveText(["Legacy"]);
    await page.click(".prood-home-settings summary");
    await page.click("[data-widget-reset]");
    await expect(page.locator(".prood-personal-sync")).toBeHidden();
    await other.reload();
    await expect(other.locator(".prood-home-content")).toBeVisible();
    await expect(other.locator("[data-widget]")).toHaveCount(0);
  } finally { await other.close(); await server.close(); }
});

test("search opens the matching comment, field or file", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, ws, project, url } = await setup(server);
    const field = (await api<{ field: { id: string } }>(server.baseURL, "/api/v1/projects/" + project.id + "/custom-fields", {
      method: "POST", jar, json: { name: "Owner memo", fieldType: "text" },
    })).data.field;
    const task = await createTask(server, jar, project.id, { title: "Proposal", customFields: { [field.id]: "sunflower" } });
    await api(server.baseURL, "/api/v1/tasks/" + task.id + "/comments", {
      method: "POST", jar, json: { body: "For the lavender team" },
    });
    const form = new FormData();
    form.set("workspaceId", ws.id);
    form.set("ownerType", "task");
    form.set("ownerId", task.id);
    form.set("filename", "jasmine.txt");
    form.set("file", new Blob(["hello"], { type: "text/plain" }), "jasmine.txt");
    const upload = await fetch(server.baseURL + "/api/v1/attachments", fixtureWrite(server.baseURL + "/api/v1/attachments", {
      method: "POST", headers: { origin: server.baseURL, cookie: jar.toHeader(), "X-Prood-Upload": "1" }, body: form,
    }));
    expect(upload.status).toBe(201);
    await login(page, server.baseURL);
    for (const [term, kind] of [["lavender", "comment"], ["sunflower", "field"], ["jasmine", "attachment"]] as const) {
      await page.goto(url + "&view=list");
      await expect(page.locator("[data-task-row=" + task.id + "]").first()).toBeVisible();
      await page.keyboard.press("Control+k");
      await page.fill("[data-search-input]", term);
      const result = page.locator("[data-detail-match=" + kind + "]");
      await expect(result).toContainText(term);
      await result.locator("button").first().click();
      const hit = page.locator("[data-search-hit=" + kind + "]");
      await expect(hit).toBeVisible();
      if (kind === "comment") await expect(hit).toContainText(term);
    }
  } finally { await server.close(); }
});

test("comment search fetches a distant comment by ID without walking cursors", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
  try {
    const { jar, project, url } = await setup(server);
    const task = await createTask(server, jar, project.id, { title: "Archive" });
    for (let i = 0; i < 65; i++) {
      await api(server.baseURL, "/api/v1/tasks/" + task.id + "/comments", {
        method: "POST", jar, json: { body: i ? "Recent " + i : "lavender target" },
      });
    }
    await login(page, server.baseURL);
    const reads: URLSearchParams[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/tasks/" + task.id + "/timeline")) reads.push(url.searchParams);
    });
    await page.goto(url + "&view=list");
    await expect(page.locator("[data-task-row=" + task.id + "]").first()).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.fill("[data-search-input]", "lavender");
    await page.locator("[data-detail-match=comment] button").first().click();
    const hit = page.locator("[data-search-hit=comment]");
    await expect(hit).toContainText("lavender target");
    await expect(hit).toBeFocused();
    expect(reads).toHaveLength(2);
    expect(reads[1]?.get("anchorId")).toBeTruthy();
    expect(reads.every(q => !q.has("cursor") && q.get("eventType") === "comment.created")).toBe(true);
    await page.locator("[data-timeline-restore]").press("Enter");
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    await expect(timeline.locator("[part~=comment]").first()).toContainText("Recent 64");
    await expect(timeline.locator("select").first()).toHaveValue("comment.created");
    await expect(page.locator("[data-timeline-restore]")).toBeHidden();
    await expect(hit).toHaveCount(0);
  } finally { await server.close(); }
});

test("comment search retries an interrupted anchor after a realtime comment refresh", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { jar, project, url } = await setup(server);
    const task = await createTask(server, jar, project.id, { title: "Archive" });
    const add = (body: string) => api(server.baseURL, "/api/v1/tasks/" + task.id + "/comments", {
      method: "POST", jar, json: { body },
    });
    for (let i = 0; i < 52; i++) await add(i ? "Recent " + i : "lavender target");
    await login(page, server.baseURL);
    let arrive!: () => void;
    const arrived = new Promise<void>(resolve => { arrive = resolve; });
    let anchors = 0;
    await page.route("**/tasks/" + task.id + "/timeline?*", async route => {
      if (!new URL(route.request().url()).searchParams.has("anchorId") || ++anchors !== 1)
        return route.continue();
      const response = await route.fetch();
      arrive();
      await gate;
      await route.fulfill({ response });
    });
    await page.goto(url + "&view=list");
    await expect(page.locator("[data-task-row=" + task.id + "]").first()).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.fill("[data-search-input]", "lavender");
    await page.locator("[data-detail-match=comment] button").first().click();
    await arrived;
    const refreshed = page.waitForResponse(response =>
      response.url().includes("/tasks/" + task.id + "/timeline?") && !response.url().includes("anchorId"));
    await add("Concurrent comment");
    await refreshed;
    release();
    const hit = page.locator("[data-search-hit=comment]");
    await expect(hit).toContainText("lavender target");
    await expect(hit).toBeFocused();
    expect(anchors).toBe(2);
  } finally { release(); await server.close(); }
});

test("comment search resolves the exact ID for identical text and timestamps", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, url } = await setup(server);
    const task = await createTask(server, jar, project.id, { title: "Review" });
    const body = "confirmed lavender";
    await api(server.baseURL, "/api/v1/tasks/" + task.id + "/comments", {
      method: "POST", jar, json: { body },
    });
    let reads = 0;
    // Keep the real search result and insert a different author's identical
    // comment before it in the timeline response.
    await page.route("**/tasks/" + task.id + "/timeline?*", async route => {
      reads++;
      const response = await route.fetch();
      const json = await response.json();
      const comment = json.page.entries.find((e: { family: string }) => e.family === "comment");
      if (comment) {
        comment.actor.label = "Target author";
        json.page.entries.unshift({
          ...comment, id: "other-comment",
          actor: { kind: "user", id: "other-user", label: "Other author" },
        });
      }
      await route.fulfill({ response, json });
    });
    await login(page, server.baseURL);
    await page.goto(url + "&view=list");
    await expect(page.locator("[data-task-row=" + task.id + "]").first()).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.fill("[data-search-input]", "lavender");
    await page.locator("[data-detail-match=comment] button").first().click();
    await expect(page.locator('timeline-kit [part~="comment"]')).toHaveCount(2);
    await expect(page.locator("[data-search-hit=comment]")).toContainText("Target author");
    expect(reads).toBe(1);
  } finally { await server.close(); }
});

test("shows unsynced edits, retries and opens the same bookmark and workload scopes", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url } = await setup(server);
    await login(page, server.baseURL);
    await page.goto(url + "&view=home");
    await page.click(".prood-home-settings summary");
    await page.route("**/me/personal-lists", route => route.request().method() === "PUT"
      ? route.fulfill({ status: 503, json: {} }) : route.continue());
    await page.check("[data-widget-toggle=saved]");
    await expect(page.locator(".prood-personal-sync button")).toHaveCount(1);
    await page.unroute("**/me/personal-lists");
    await page.click(".prood-personal-sync button");
    await expect(page.locator(".prood-personal-sync")).toBeHidden();
    await page.check("[data-widget-toggle=load]");
    await expect(page.locator("[data-widget=load] button")).toContainText("· 0");
    await page.click("[data-widget=load] button");
    await expect(page).toHaveURL(/workload=this_week/);
    await page.goto(url + "&view=home");
    await expect(page.locator("[data-widget=saved] button")).toContainText("· 0");
    await page.click("[data-widget=saved] button");
    await expect(page).toHaveURL(/inboxFilter=saved/);
    await expect(page.locator("[data-inbox-filter=saved]")).toHaveAttribute("aria-pressed", "true");
  } finally { await server.close(); }
});
