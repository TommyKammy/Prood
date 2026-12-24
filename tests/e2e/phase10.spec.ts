import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse } from "@prood/contracts";
import { runAdminCli } from "@prood/server";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, VIEWER_EMAIL, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, getTask, inviteUser, patchTask, startE2EServer,
  type E2EServer,
} from "./helpers.js";

async function login(server: E2EServer, page: Page, viewer = false) {
  const res = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
    headers: { origin: server.baseURL },
    data: viewer ? { email: VIEWER_EMAIL, password: USER_PASSWORD } : { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(res.ok()).toBeTruthy();
}

async function setup(server: E2EServer, page: Page) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "studio");
  const project = await createProject(server, jar, ws.id, "Launch");
  const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
  const today = (await api<MyTasksResponse>(server.baseURL, "/api/v1/workspaces/" + ws.id + "/my-tasks", { jar })).data.asOfDate;
  const seed = (title: string, extra = {}) => createTask(server, jar, project.id, {
    title, assigneeId: me, dueOn: today, ...extra,
  });
  const task = await seed("Review copy", { progress: 60 });
  const next = await seed("Ship");
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=";
  await login(server, page);
  return { jar, ws, project, seed, task, next, url };
}

test("completion has a pending state, survives filtering and undoes only its own version", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, task, next, url, project } = await setup(server, page);
    const row = page.locator(`[data-task-row="${task.id}"]`);
    const check = row.locator("[data-task-complete-toggle]");
    const undo = page.locator("[data-completion-action]");
    const read = async () => (await getTask(server, jar, task.id)).task!;
    let writes = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/tasks/" + task.id, async route => {
      if (route.request().method() === "PATCH") {
        writes++;
        await gate;
      }
      await route.continue();
    });
    await page.goto(url + "list&completion=incomplete");
    try {
      await row.press("Control+Enter");
      await expect(check).toHaveAttribute("aria-busy", "true");
      await check.evaluate(el => (el as HTMLButtonElement).click());
      await expect.poll(() => writes).toBe(1);
    } finally { release(); }
    await expect(row).toHaveCount(0);
    await expect(page.locator(`[data-task-row="${next.id}"]`)).toBeFocused();
    await expect(undo).toHaveText("Undo");
    expect((await read()).completedAt).not.toBeNull();
    await undo.click();
    await expect(check).toHaveAttribute("aria-pressed", "false");
    expect(await read()).toMatchObject({ completedAt: null, statusId: task.statusId, progress: 60 });
    expect(writes).toBe(2);
    await page.goto(url + "list&completion=all");
    await check.click();
    await expect(undo).toHaveText("Undo");
    await expect(row.locator("[data-task-status]")).toHaveText(project.statuses.find(s => s.id === task.statusId)?.name ?? "—");
    const saved = await read();
    expect((await patchTask(server, jar, task.id, { title: "Another edit", expectedVersion: saved.version })).status).toBe(200);
    await undo.click();
    await expect(page.locator("[data-completion-toast]")).toContainText("Task changed");
    expect(await read()).toMatchObject({ title: "Another edit", completedAt: saved.completedAt });
  } finally { await server.close(); }
});

test("pane commits completion directly, protects drafts on failure and handles done status", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, task, url, seed, project } = await setup(server, page);
    const done = project.statuses.find(s => s.category === "done")!;
    const staged = await seed("Accepted", { statusId: done.id });
    const pane = page.locator("[data-task-pane-complete-toggle]");
    const title = page.locator("[data-task-pane-title]");
    const open = (id: string) => page.click(`[data-task-row="${id}"] [data-list-open-task]`);
    await page.goto(url + "list&completion=all");
    await open(task.id);
    await pane.click();
    await expect(pane).toHaveAttribute("aria-pressed", "true");
    const completed = (await getTask(server, jar, task.id)).task!;
    expect(completed.completedAt).not.toBeNull();
    // A title edit can autosave before the user clicks the completion toggle.
    await page.route("**/tasks/" + task.id, route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 500, json: { code: "INTERNAL", messageKey: "error.generic" } }) : route.continue());
    await title.fill("Edited before reopening");
    await expect(pane).toHaveText("Completed");
    await expect(pane).toHaveAccessibleName("Mark incomplete");
    await pane.click();
    await expect(page.locator("[data-completion-action]")).toHaveText("Retry");
    await expect(title).toHaveValue("Edited before reopening");
    await expect(pane).toHaveAttribute("aria-pressed", "true");
    expect((await getTask(server, jar, task.id)).task).toMatchObject({
      title: completed.title, completedAt: completed.completedAt, version: completed.version,
    });
    await page.unroute("**/tasks/" + task.id);
    await page.click("[data-completion-action]");
    await expect(pane).toHaveAttribute("aria-pressed", "false");
    expect((await getTask(server, jar, task.id)).task).toMatchObject({ title: "Edited before reopening", completedAt: null, progress: 60 });
    await page.click("[data-task-pane-close]");
    await open(staged.id);
    await expect(pane).toHaveAttribute("aria-pressed", "false");
    await pane.click();
    await expect(pane).toHaveAttribute("aria-pressed", "true");
    await pane.click();
    await expect(pane).toHaveAttribute("aria-pressed", "false");
    expect((await getTask(server, jar, staged.id)).task!.statusId).toBe(done.id);
    await page.click("[data-completion-action]");
    await expect(pane).toHaveAttribute("aria-pressed", "true");
    expect((await getTask(server, jar, staged.id)).task!.statusId).toBe(done.id);
  } finally { await server.close(); }
});

test("board groups by completion without workflow moves and shares read-only schedule marks", async ({ page, browser }) => {
  const server = await startE2EServer();
  const viewer = await browser.newPage();
  try {
    const { jar, task, ws, url, seed, project } = await setup(server, page);
    const staged = await seed("Done stage", { statusId: project.statuses.find(s => s.category === "done")!.id });
    const both = await seed("Done with date", { statusId: staged.statusId });
    expect((await patchTask(server, jar, both.id, {
      completedAt: new Date().toISOString(), expectedVersion: both.version,
    })).status).toBe(200);
    await page.goto(url + "board&completion=all");
    await expect(page.locator("[data-task-count]")).toHaveText("1 of 4 completed");
    await page.selectOption("[data-board-group-by]", "completion");
    const card = page.locator(`[data-board-column=completed] [data-board-card="${task.id}"]`);
    await page.click(`[data-board-complete="${task.id}"]`);
    await expect(card).toBeVisible();
    await expect(page.locator("[data-task-count]")).toHaveText("2 of 4 completed");
    await expect(card).toHaveJSProperty("draggable", false);
    await expect(page.locator("[data-task-pane]")).toHaveCount(0);
    expect((await getTask(server, jar, task.id)).task).toMatchObject({ statusId: task.statusId, progress: 60 });
    await page.reload();
    await expect(page.locator(`[data-board-complete="${task.id}"]`)).toHaveAttribute("aria-pressed", "true");
    await inviteUser(server, jar, ws.id, VIEWER_EMAIL, "viewer");
    await login(server, viewer, true);
    for (const [view, attr] of [["list", "task-row"], ["board", "board-card"], ["timeline", "timeline-task"], ["calendar", "calendar-task"]]) {
      await viewer.goto(url + view + "&completion=all");
      if (view === "list" || view === "board") {
        await expect(viewer.locator("[data-task-count]")).toHaveText("2 of 4 completed");
      }
      const openItem = viewer.locator(`[data-${attr}="${staged.id}"]`).first();
      await expect(openItem).toBeVisible();
      if (view === "list" || view === "board") await expect(openItem.locator("span.prood-check.is-completed")).toHaveCount(0);
      else await expect(openItem).not.toHaveClass(/is-completed/);
      for (const id of [task.id, both.id]) {
        const item = viewer.locator(`[data-${attr}="${id}"]`).first();
        if (view === "list" || view === "board") await expect(item.locator("span.prood-check.is-completed")).toBeVisible();
        else await expect(item).toHaveClass(/is-completed/);
      }
      await expect(viewer.locator("[data-completion-id]")).toHaveCount(0);
    }
  } finally { await viewer.close(); await server.close(); }
});

test("Phase 32-A2 classifies by timestamp while preflight still identifies the legacy delta", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, task, next, url, seed, project } = await setup(server, page);
    const done = project.statuses.find(s => s.category === "done")!;
    const legacy = await seed("Released without timestamp", { statusId: done.id });
    const both = await seed("Released with timestamp", { statusId: done.id });
    for (const item of [next, both]) {
      expect((await patchTask(server, jar, item.id, {
        completedAt: new Date().toISOString(), expectedVersion: item.version,
      })).status).toBe(200);
    }
    await page.goto(url + "list&completion=completed");
    const rows = page.locator("[data-task-row]");
    await expect(rows).toHaveCount(2);
    const displayed = await rows.evaluateAll(items => items.map(item => item.getAttribute("data-task-row")));
    expect(new Set(displayed)).toEqual(new Set([next.id, both.id]));
    const lines: string[] = [];
    expect(await runAdminCli(["admin", "completion-preflight", "--details"], {
      db: server.db, writeLine: line => lines.push(line),
    })).toBe(2);
    const { totals, review } = JSON.parse(lines[0]!);
    expect(totals).toMatchObject({ total: 4, currentCompleted: 3, timestampCompleted: 2 });
    expect(review).toEqual([expect.objectContaining({ taskId: legacy.id, issue: "missingCompletedAt" })]);
    await page.reload();
    await expect(rows).toHaveCount(2);
    await page.goto(url + "list&completion=incomplete");
    await expect(rows).toHaveCount(2);
    await expect(page.locator(`[data-task-row="${task.id}"]`)).toBeVisible();
    await page.locator(`[data-task-row="${legacy.id}"] [data-list-open-task]`).click();
    await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveAttribute("aria-pressed", "false");
    expect((await getTask(server, jar, legacy.id)).task).toMatchObject({
      statusId: done.id, completedAt: null, version: legacy.version,
    });
  } finally { await server.close(); }
});

test("mobile completion targets are reachable, compact and usable with reduced motion", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, seed, task } = await setup(server, page);
    await seed("告知文の確認");
    await seed("長いタスク名が折り返すときも、隣の操作が押せることを確認します".repeat(3));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(url + "list&completion=all");
    const checks = page.locator("[data-task-complete-toggle]");
    await expect(checks).toHaveCount(4);
    await expect(checks.nth(2)).toBeInViewport({ ratio: 1 });
    const check = page.locator(`[data-task-complete-toggle="${task.id}"]`);
    // A list refresh can detach the button between locator resolution and measurement.
    await expect.poll(async () => {
      const hit = await check.boundingBox();
      return hit ? Math.min(hit.width, hit.height) : 0;
    }, { message: "The completion target must be at least 44 × 44 CSS pixels" }).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await check.click();
    await expect(check).toHaveAttribute("aria-pressed", "true");
    // The post-save list refresh can replace the button between lookup and style inspection.
    await expect(check).toHaveCSS("animation-name", "none", { pseudo: "before" });
    await expect(check).toHaveCSS("animation-name", "none", { pseudo: "after" });
    await page.emulateMedia({ reducedMotion: "reduce", forcedColors: "active" });
    await expect.poll(() => check.evaluate(el => {
      const fill = getComputedStyle(el, "::before").backgroundColor;
      const ink = getComputedStyle(el, "::after").backgroundColor;
      return el.isConnected && el.getAttribute("aria-pressed") === "true" && !!fill && !!ink && fill !== ink;
    })).toBe(true);
    await page.click("[data-views-more]");
    await expect(page.locator("[data-builtin-view-tab=calendar]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-views-more]")).toHaveAttribute("aria-expanded", "false");
  } finally { await server.close(); }
});
