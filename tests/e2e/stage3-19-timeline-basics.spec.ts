import { expect, test, type Page } from "@playwright/test";
import type {
  TaskDependencyResponse,
} from "@prood/contracts";
import { addDaysToIsoDate, formatDateInTimezone } from "@prood/domain";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  patchTask,
  createWorkspace,
  startE2EServer,
  toggleSidebarTheme,
  type E2EServer,
} from "./helpers.js";
import { attachHealthListeners, assertCleanHealth, signIn, visibleBox } from "./stage3-19-helpers.js";

test.describe.configure({ mode: "parallel" });

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

test("Timeline distinguishes short dates and milestones, packs labels and keeps dependency lines usable", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Short dates", "short-dates");
  const project = await createProject(server, jar, ws.id, "Release");
  const day = (n: number) => addDaysToIsoDate(formatDateInTimezone(new Date(), "UTC"), n);
  const seed = (body: Record<string, unknown>) => createTask(server!, jar, project.id, body);
  const one = await seed({ title: "Design review", startOn: day(0), dueOn: day(0) });
  const due = await seed({ title: "A", dueOn: day(5) });
  const milestone = await seed({ title: "Launch", taskKind: "milestone", dueOn: day(7) });
  const done = await seed({ title: "Signed", dueOn: day(8), statusId: project.statuses.find(s => s.category === "done")!.id });
  expect((await patchTask(server, jar, done.id, { completedAt: new Date().toISOString(), expectedVersion: done.version })).status).toBe(200);
  const long = await seed({ title: "スマートフォン向けナビゲーションの設計", startOn: day(0), dueOn: day(4) });
  const dep = await api<TaskDependencyResponse>(server.baseURL, "/api/v1/tasks/" + due.id + "/dependencies", {
    method: "POST", jar, json: { type: "blocks", expectedVersion: due.version, targetTaskId: milestone.id },
  });
  expect(dep.status).toBe(201);
  const health = await attachHealthListeners(page);
  await page.setViewportSize({ width: 1370, height: 755 });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const bar = (id: string) => page.locator('[data-timeline-bar="' + id + '"]');
  await page.locator("[data-timeline-layout]").selectOption("compact");
  await expect(bar(one.id)).not.toHaveClass(/is-deadline|is-milestone/);
  await expect(bar(due.id)).toHaveClass(/is-deadline/);
  const date = day(5).split("-").map(Number);
  const stamp = bar(due.id).locator(".prood-timeline-deadline");
  await expect(stamp).toHaveText("Due " + date[1] + "/" + date[2]);
  await expect(bar(milestone.id)).toHaveAccessibleName(/Launch.*Milestone.*Critical path/);
  await expect(bar(milestone.id).locator(".prood-timeline-deadline")).toHaveCount(0);
  await expect(bar(milestone.id).locator(".prood-timeline-milestone-diamond")).toBeVisible();
  await expect(bar(done.id).locator(".prood-timeline-done")).toBeVisible();
  await expect(bar(done.id)).toHaveAccessibleName(/Completed/);
  expect((await visibleBox(bar(long.id).locator(".prood-timeline-title"))).height).toBe(24);
  expect((await visibleBox(bar(one.id).locator(".prood-timeline-title"))).width).toBeGreaterThan(55);
  expect(await bar(due.id).getAttribute("data-track")).not.toBe(await bar(milestone.id).getAttribute("data-track"));
  const overlaps = await page.locator("[data-timeline-bar]").evaluateAll(bars => bars.some(b => {
    const name = b.querySelector(".prood-timeline-bar-label")!.getBoundingClientRect();
    return bars.some(other => {
      const rect = other.getBoundingClientRect();
      return other !== b && rect.left < name.right && rect.right > name.left && rect.top < name.bottom && rect.bottom > name.top;
    });
  }));
  expect(overlaps).toBe(false);
  await bar(due.id).hover();
  await expect(page.locator(".prood-timeline-hover-date")).toContainText("Critical path");
  const check = page.locator('[data-timeline-complete="' + due.id + '"]');
  const target = await visibleBox(check);
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
  await expect(check).toBeVisible();
  await expect(stamp).toBeVisible();
  const point = await page.locator("[data-timeline-dep-hit]").evaluate(el => {
    const path = el as SVGPathElement;
    const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
    return { x: p.x, y: p.y };
  });
  await page.mouse.move(point.x, point.y);
  await expect(page.locator("[data-timeline-unlink]")).toBeVisible();
  await page.keyboard.press("Escape");
  await bar(due.id).click();
  await expect(page.locator("[data-task-pane-start]")).toHaveValue("");
  await expect(page.locator("[data-task-pane-due]")).toHaveValue(day(5));
  await expect(stamp).toBeInViewport({ ratio: 1 });
  await page.locator("[data-task-pane-close]").click();
  await expect(stamp).toBeVisible();
  await assertCleanHealth(page, health);
});

test("Timeline palette follows project statuses in both themes and persists locally without mutations", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Colors", "colors");
  const project = await createProject(server, jar, ws.id, "Palette");
  const today = formatDateInTimezone(new Date(), "UTC");
  const seed = (category: string) => createTask(server!, jar, project.id, {
    title: category, startOn: today, dueOn: addDaysToIsoDate(today, 3),
    statusId: project.statuses.find(s => s.category === category)!.id,
  });
  const a = await seed("todo");
  const b = await seed("in_progress");
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  const tasksPath = `**/projects/${project.id}/tasks*`;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(tasksPath, async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  const loading = page.waitForRequest(tasksPath);
  try {
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
    await loading;
    await expect(page.locator("[data-timeline-tool=options]")).toHaveCount(0);
    await expect(page.locator("[data-timeline-tool=sort]")).toHaveCount(0);
  } finally {
    release();
  }
  const fill = (id: string) => page.locator('[data-timeline-bar="' + id + '"]').evaluate(el => getComputedStyle(el).backgroundColor);
  const same = async () => await fill(a.id) === await fill(b.id);
  const options = page.locator("[data-timeline-tool=options]");
  const palette = page.locator("[data-timeline-palette]");
  const writes: string[] = [];
  await options.click();
  await expect(palette).toHaveValue("standard");
  expect(await same()).toBe(true);
  const standard = await fill(a.id);
  page.on("request", req => {
    if (/^(POST|PUT|PATCH|DELETE)$/.test(req.method()) && req.url().includes("/api/")) writes.push(req.url());
  });
  await palette.selectOption("status");
  for (const status of project.statuses) await expect(page.locator(".prood-timeline-legend")).toContainText(status.name);
  await expect.poll(same).toBe(false);
  await palette.selectOption("none");
  await expect.poll(same).toBe(true);
  expect(await fill(a.id)).not.toBe(standard);
  await palette.selectOption("status");
  await page.keyboard.press("Escape");
  await expect.poll(same).toBe(false);
  expect(writes).toEqual([]);
  await page.reload();
  await options.click();
  await expect(palette).toHaveValue("status");
  await page.keyboard.press("Escape");
  await toggleSidebarTheme(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(same).toBe(false);
  await assertCleanHealth(page, health);
});

test("Timeline bar actions complete and reopen one task, copy a usable link and preserve filter focus", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Bar actions", "bar-actions");
  const project = await createProject(server, jar, ws.id, "Release");
  const today = formatDateInTimezone(new Date(), "UTC");
  const done = project.statuses.find(s => s.category === "done")!;
  const a = await createTask(server, jar, project.id, { title: "Write", startOn: today, dueOn: addDaysToIsoDate(today, 4) });
  const b = await createTask(server, jar, project.id, { title: "Ship", dueOn: addDaysToIsoDate(today, 6), statusId: done.id });
  expect((await patchTask(server, jar, b.id, { completedAt: new Date().toISOString(), expectedVersion: b.version })).status).toBe(200);
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline";
  await page.goto(url);
  const bar = (id: string) => page.locator('[data-timeline-bar="' + id + '"]');
  const check = (id: string) => page.locator('[data-timeline-complete="' + id + '"]');
  const action = (key: string) => page.locator('[data-timeline-action="' + key + '"]');
  const writes: string[] = [];
  page.on("request", req => { if (req.method() === "PATCH") writes.push(req.url().split("/").at(-1)!); });
  const patch = (id: string) => page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/tasks/" + id));
  await expect(bar(b.id)).toHaveClass(/is-completed/);
  await bar(a.id).hover();
  await expect(check(a.id)).toBeVisible();
  for (const task of [a, b]) {
    await bar(task.id).hover();
    const lane = page.locator('[data-timeline-lane="' + task.id + '"]');
    for (const control of await lane.locator("[data-timeline-complete], [data-timeline-more], [data-timeline-connector], [data-timeline-resize]").all()) {
      expect(await control.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el;
      })).toBe(true);
    }
  }
  await bar(a.id).hover();
  const saved = patch(a.id);
  await check(a.id).click();
  const response = await saved;
  expect(response.request().postDataJSON().expectedVersion).toBe(a.version);
  expect((await response.json()).task.completedAt).toBeTruthy();
  await expect(bar(a.id)).toHaveClass(/is-completed/);
  await expect(page.locator("aside[data-task-pane]")).toBeHidden();
  await page.reload();
  await expect(bar(a.id)).toHaveClass(/is-completed/);
  await bar(a.id).click({ button: "right" });
  await expect(page.getByRole("menu", { name: "Write" })).toBeVisible();
  await action("details").click();
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveText("Completed");
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveAccessibleName("Mark incomplete");
  await page.locator("[data-task-pane-close]").click();
  await bar(a.id).hover();
  await check(a.id).click();
  await bar(a.id).press("Enter");
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveText("Mark complete");
  await page.locator("[data-task-pane-complete-toggle]").click();
  await expect(bar(a.id)).toHaveClass(/is-completed/);
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveText("Completed");
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveAccessibleName("Mark incomplete");
  await page.locator("[data-task-pane-close]").click();
  await page.locator("[data-nav-view=list]").click();
  await expect(page.locator('[data-task-complete-toggle="' + a.id + '"]')).toHaveClass(/is-completed/);
  await page.locator("[data-nav-view=timeline]").click();
  await page.locator("[data-timeline-layout]").selectOption("compact");
  await bar(a.id).click({ modifiers: ["Control"] });
  await bar(b.id).click({ modifiers: ["Control"] });
  await bar(b.id).click({ button: "right" });
  await expect(page.getByRole("menu", { name: "Ship" })).toBeVisible();
  const reopen = patch(b.id);
  await action("complete").click();
  const reopened = (await (await reopen).json()).task;
  expect(reopened.completedAt).toBeNull();
  expect(reopened.statusId).toEqual(done.id);
  await expect(bar(b.id)).not.toHaveClass(/is-completed/);
  await expect(bar(a.id)).toHaveClass(/is-completed/);
  await bar(b.id).press("Shift+F10");
  await expect(action("details")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(bar(b.id)).toBeFocused();
  await bar(b.id).hover();
  await page.locator('[data-timeline-more="' + b.id + '"]').click();
  // Intercept only the clipboard in this test so it never replaces user data.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text: string) => { document.body.dataset.copiedLink = text; },
    } });
  });
  await action("copy").click();
  await expect(page.locator(".prood-timeline-copied")).toBeVisible();
  const copied = await page.locator("body").getAttribute("data-copied-link");
  expect(copied).toBe(url + "&task=" + b.id);
  await page.goto(copied!);
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveText("Mark complete");
  await page.locator("[data-task-pane-close]").click();
  await bar(a.id).hover();
  await check(a.id).click();
  await expect(bar(a.id)).not.toHaveClass(/is-completed/);
  await page.locator("[data-timeline-tool=filter]").click();
  await page.locator("[data-quick-filter=incomplete]").click();
  await expect(page.locator("[data-timeline-clear]")).toBeVisible();
  await bar(b.id).hover();
  await check(b.id).click();
  await expect(bar(b.id)).toHaveCount(0);
  await expect(bar(a.id)).toBeFocused();
  await bar(a.id).hover();
  await check(a.id).click();
  await expect(bar(a.id)).toHaveCount(0);
  await expect(page.locator("[data-timeline-tool=filter]")).toBeFocused();
  expect(writes).toEqual([a.id, a.id, a.id, b.id, a.id, b.id, a.id]);
  await assertCleanHealth(page, health);
});

test("Timeline section actions rename, cancel and move without changing task membership", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Header actions", "header-actions");
  const project = await createProject(server, jar, ws.id, "Schedule");
  const sections = "/api/v1/projects/" + project.id + "/sections";
  const add = async (name: string) => (await api<{ section: { id: string } }>(server!.baseURL, sections,
    { method: "POST", jar, json: { name } })).data.section.id;
  const first = await add("Brief");
  const second = await add("Build");
  const task = await createTask(server, jar, project.id, {
    title: "Review", dueOn: formatDateInTimezone(new Date(), "UTC"), sectionId: first,
  });
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const header = page.locator('[data-timeline-section="' + first + '"]');
  const more = page.locator('[data-timeline-section-more="' + first + '"]');
  const rename = page.locator("[data-timeline-rename]");
  const action = (key: string) => page.locator('[data-timeline-action="' + key + '"]');
  const writes: string[] = [];
  page.on("request", r => { if (r.method() !== "GET" && r.url().includes(sections)) writes.push(r.method()); });
  await header.hover();
  await more.click();
  await expect(action("up")).toBeDisabled();
  await action("rename").click();
  await expect(rename).toBeFocused();
  await rename.fill("Not saved");
  await rename.press("Escape");
  await expect(header).toHaveText("Brief");
  await header.click({ button: "right" });
  await action("rename").click();
  await rename.fill("Planning");
  await rename.press("Enter");
  await expect(header).toHaveText("Planning");
  await page.locator("[data-timeline-layout]").selectOption("compact");
  await header.press("Shift+F10");
  await action("down").click();
  const all = page.locator("[data-timeline-section]");
  await expect(all.first()).toHaveAttribute("data-timeline-section", second);
  await page.reload();
  await expect(all.nth(1)).toHaveAttribute("data-timeline-section", first);
  await expect(header).toContainText("Planning");
  await expect(page.locator('[data-timeline-lane="' + task.id + '"]')).toHaveAttribute("data-section-id", first);
  await header.click();
  await header.hover();
  await more.click();
  await expect(action("down")).toBeDisabled();
  await action("up").click();
  await expect(all.first()).toHaveAttribute("data-timeline-section", first);
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await header.click();
  await page.locator("[data-nav-view=list]").click();
  await expect(page.locator('[data-section-collapse="' + first + '"]')).toHaveAttribute("aria-label", "Planning");
  expect(writes).toEqual(["PATCH", "POST", "POST"]);
  await assertCleanHealth(page, health);
});

test("Timeline actions reject stale completion and section drafts and recover from denied writes", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline conflict", "timeline-conflict");
  const project = await createProject(server, jar, ws.id, "Schedule");
  const sections = "/api/v1/projects/" + project.id + "/sections";
  const section = (await api<{ section: { id: string } }>(server.baseURL, sections,
    { method: "POST", jar, json: { name: "Planning" } })).data.section.id;
  const task = await createTask(server, jar, project.id, {
    title: "Review", dueOn: formatDateInTimezone(new Date(), "UTC"), sectionId: section,
  });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  const stale = await page.context().newPage();
  try {
    await stale.route("**/workspaces/*/events*", route => route.fulfill({
      contentType: "text/event-stream", body: "retry: 60000\n: waiting\n\n",
    }));
    const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline";
    await Promise.all([page.goto(url), stale.goto(url)]);
    const bar = (tab: Page) => tab.locator('[data-timeline-bar="' + task.id + '"]');
    const toggle = async (tab: Page) => {
      await bar(tab).hover();
      const result = tab.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/tasks/" + task.id));
      await tab.locator("[data-timeline-complete]").click();
      return (await result).status();
    };
    await expect(bar(stale)).toBeVisible();
    expect(await toggle(page)).toBe(200);
    await expect(bar(stale)).not.toHaveClass(/is-completed/);
    expect(await toggle(stale)).toBe(409);
    await expect(stale.locator(".prood-schedule-notice")).toContainText("Updated elsewhere");
    await expect(bar(stale)).toHaveClass(/is-completed/);
    await stale.route("**/tasks/" + task.id, route => route.fulfill({
      status: 403, json: { error: { code: "FORBIDDEN", messageKey: "error.forbidden" } },
    }), { times: 1 });
    expect(await toggle(stale)).toBe(403);
    await expect(stale.locator(".prood-schedule-notice")).toBeVisible();
    await expect(bar(stale)).toHaveClass(/is-completed/);
    const header = (tab: Page) => tab.locator('[data-timeline-section="' + section + '"]');
    for (const tab of [stale, page]) {
      await header(tab).click({ button: "right" });
      await tab.locator('[data-timeline-action="rename"]').click();
      await tab.locator("[data-timeline-rename]").fill(tab === page ? "Winner" : "Stale edit");
    }
    await page.locator("[data-timeline-rename]").press("Enter");
    await expect(header(page)).toHaveText("Winner");
    const result = stale.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(sections + "/" + section));
    await stale.locator("[data-timeline-rename]").press("Enter");
    expect((await result).status()).toBe(409);
    await expect(header(stale)).toHaveText("Winner");
    await expect(stale.locator(".prood-schedule-notice")).toContainText("Updated elsewhere");
  } finally {
    await stale.close();
  }
});

test("Timeline touch menu edits a short task while preserving its resize and connection targets", async ({ browser }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Touch work", "touch-work");
  const project = await createProject(server, jar, ws.id, "Schedule");
  const section = await api<{ section: { id: string } }>(server.baseURL, "/api/v1/projects/" + project.id + "/sections", {
    method: "POST", jar, json: { name: "Launch" },
  });
  const task = await createTask(server, jar, project.id, {
    title: "One day", dueOn: formatDateInTimezone(new Date(), "UTC"), sectionId: section.data.section.id,
  });
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 820, height: 900 } });
  try {
    const health = await attachHealthListeners(page);
    await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
    await page.locator("[data-timeline-layout]").selectOption("compact");
    await page.locator("[data-timeline-today]").tap();
    const more = page.locator("[data-timeline-more]");
    await expect(more).toBeVisible();
    await more.tap();
    const menu = page.getByRole("menu", { name: task.title });
    await expect(menu).toBeInViewport({ ratio: 1 });
    await menu.locator('[data-timeline-action="complete"]').tap();
    const bar = page.locator("[data-timeline-bar]");
    await expect(bar).toHaveClass(/is-completed/);
    await expect(page.locator("[data-task-pane]")).toHaveCount(0);
    await page.reload();
    await expect(bar).toHaveClass(/is-completed/);
    await more.tap();
    await menu.locator('[data-timeline-action="complete"]').tap();
    await expect(bar).not.toHaveClass(/is-completed/);
    await page.locator("[data-timeline-section-more]").tap();
    await page.locator('[data-timeline-action="rename"]').tap();
    const input = page.locator("[data-timeline-rename]");
    await input.fill("Final");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(input).toHaveValue("Final");
    await input.blur();
    await expect(page.locator('[data-timeline-section="' + section.data.section.id + '"]')).toContainText("Final");
    await assertCleanHealth(page, health);
  } finally {
    await page.close();
  }
});

test("Timeline toolbar keeps filters across views, protects manual order and creates scheduled work", async ({ page }) => {
  // Reload must exercise filter persistence on the same workspace day, even
  // when the CI runner crosses UTC midnight between the two task requests.
  const now = Date.now();
  await page.clock.setFixedTime(new Date(now));
  server = await startE2EServer({ now: () => new Date(now) });
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline controls", "timeline-controls");
  const project = await createProject(server, jar, ws.id, "Studio");
  const today = formatDateInTimezone(new Date(now), "UTC");
  const later = addDaysToIsoDate(today, 4);
  const last = await createTask(server, jar, project.id, { title: "Later", startOn: later, dueOn: later });
  const first = await createTask(server, jar, project.id, { title: "Now", startOn: today, dueOn: today });
  const health = await attachHealthListeners(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const tool = (name: string) => page.locator('[data-timeline-tool="' + name + '"]');
  const rows = page.locator("[data-timeline-row]");
  await expect(rows).toHaveCount(2);
  // Read both controls in one layout pass, including during toolbar replacement.
  await expect.poll(() => page.evaluate(() => {
    const bounds = (name: string) => {
      const controls = document.querySelectorAll(`[data-timeline-tool="${name}"]`);
      const control = controls.length === 1 ? controls.item(0) : null;
      return control?.checkVisibility({ visibilityProperty: true }) ? control.getBoundingClientRect() : null;
    };
    const filter = bounds("filter");
    const add = bounds("add");
    if (!filter?.width || !filter.height || !add?.width || !add.height) return Infinity;
    return Math.abs(filter.y - add.y);
  })).toBeLessThan(4);
  await expect(page.locator(".prood-task-filters")).toBeHidden();
  await tool("filter").click();
  await page.locator("[data-quick-filter=today]").click();
  await expect(rows).toHaveCount(1);
  await expect(tool("filter").locator("b")).toHaveText("1");
  await page.reload();
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute("data-timeline-row", first.id);
  await page.locator("[data-nav-view=list]").click();
  await expect(page.locator("[data-task-row]")).toHaveCount(1);
  await expect(page.locator("[data-task-row]")).toHaveAttribute("data-task-row", first.id);
  await page.locator("[data-nav-view=calendar]").click();
  await expect(page.locator("[data-calendar-tool=filter] b")).toHaveText("1");
  await page.locator("[data-calendar-tool=filter]").click();
  await expect(page.locator("[data-quick-filter=today]")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await page.locator("[data-nav-view=timeline]").click();
  await page.locator("[data-timeline-clear]").click();
  await expect(rows).toHaveCount(2);
  await tool("filter").click();
  await page.locator("[data-filter-add]").click();
  await page.locator("[data-filter-choice=completion]").click();
  await page.locator("[data-task-filter=completion]").selectOption("incomplete");
  await page.locator("[data-list-apply]").click();
  await expect(tool("filter").locator("b")).toHaveText("1");
  await page.locator("[data-timeline-clear]").click();
  await expect(page.locator("[data-timeline-clear]")).toBeHidden();

  const manual = await rows.evaluateAll(items => items.map(item => item.dataset.timelineRow));
  await tool("sort").click();
  await page.locator("[data-timeline-sort=start]").click();
  await expect(rows.first()).toHaveAttribute("data-timeline-row", first.id);
  const bar = page.locator('[data-timeline-bar="' + first.id + '"]');
  const target = page.locator('[data-timeline-bar="' + last.id + '"]');
  const writes: string[] = [];
  page.on("request", r => { if (r.method() === "PATCH") writes.push(r.url()); });
  const pos = await visibleBox(bar);
  await page.mouse.move(pos.x + 18, pos.y + 13);
  await page.mouse.down();
  await page.mouse.move(pos.x + 18, (await visibleBox(target)).y + 20, { steps: 5 });
  await expect(page.locator(".prood-timeline-insertion")).toBeHidden();
  await page.mouse.up();
  await expect(page.locator(".prood-schedule-notice")).toContainText("manual");
  expect(writes).toEqual([]);
  await tool("sort").click();
  await page.locator("[data-timeline-sort=manual]").click();
  expect(await rows.evaluateAll(items => items.map(item => item.dataset.timelineRow))).toEqual(manual);
  await tool("options").click();
  await page.locator("[data-timeline-critical-toggle]").click();
  await tool("options").click();
  await expect(page.locator("[data-timeline-critical-toggle]")).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(tool("options")).toBeFocused();

  await page.locator("[data-timeline-add-section]").click();
  await page.locator("[data-add-section-input]").fill("Release");
  await page.locator("[data-add-section-input]").press("Enter");
  const section = page.locator("[data-timeline-section]").filter({ hasText: "Release" });
  await expect(section).toBeVisible();
  const sectionId = await section.getAttribute("data-timeline-section");
  await tool("add").click();
  await page.locator("[data-timeline-new-title]").fill("Publish");
  await page.locator(".prood-timeline-new select").selectOption(sectionId!);
  await page.locator(".prood-timeline-new input[type=date]").fill(later);
  await page.locator(".prood-timeline-new button").click();
  const created = rows.filter({ hasText: "Publish" });
  await expect(created).toHaveAttribute("data-section-id", sectionId!);
  await page.reload();
  await expect(created).toHaveAttribute("data-section-id", sectionId!);
  await expect(page.locator("[data-timeline-bar]").filter({ hasText: "Publish" })).toHaveAttribute("data-start-on", later);
  // A change from another session must update the rail without a reload.
  await api(server.baseURL, "/api/v1/projects/" + project.id + "/sections", {
    method: "POST", jar, json: { name: "From another session" },
  });
  await expect(page.locator("[data-timeline-section]").filter({ hasText: "From another session" })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 760 });
  await tool("filter").click();
  await expect(page.locator("[data-filter-add]")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(tool("filter")).toBeFocused();
  await assertCleanHealth(page, health);
});

test("Timeline aligns civil months, keeps the zoom anchor and reveals offscreen bars beside details", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Civil dates", "civil-dates");
  const project = await createProject(server, jar, ws.id, "Launch");
  const today = formatDateInTimezone(new Date(), "UTC");
  const distant = await createTask(server, jar, project.id, { title: "Leap day", startOn: "2024-02-29", dueOn: "2024-02-29" });
  const marker = await createTask(server, jar, project.id, { title: "Design review", startOn: today, dueOn: today });
  const future = await createTask(server, jar, project.id, { title: "New year", startOn: "2030-12-31", dueOn: "2031-01-01" });
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const scale = page.locator("[data-timeline-scale]");
  const rail = (id: string) => page.locator('[data-timeline-task="' + id + '"]');
  const bar = (id: string) => page.locator('[data-timeline-bar="' + id + '"]');
  await page.locator("[data-timeline-today]").click();
  await expect(rail(distant.id).locator(".prood-timeline-locator")).toContainText("←");
  await expect(rail(future.id).locator(".prood-timeline-locator")).toContainText("→");
  await bar(marker.id).hover();
  const tip = page.locator(".prood-timeline-hover-date");
  await expect(tip).toContainText(today);
  await expect(tip).toContainText(marker.title);
  await page.mouse.move(1, 1);
  await bar(marker.id).focus();
  await expect(tip).toBeVisible();
  const text = bar(marker.id).locator(".prood-timeline-bar-label");
  expect((await visibleBox(text)).x).toBeGreaterThan((await visibleBox(bar(marker.id))).x + 36);

  for (const task of [future, distant]) {
    await rail(task.id).click();
    await expect(page.locator("[data-task-pane-start]")).toHaveValue(task.startOn!);
    await expect(page.locator("[data-task-pane-due]")).toHaveValue(task.dueOn!);
    await expect(bar(task.id)).toBeInViewport({ ratio: 1 });
    const box = await visibleBox(bar(task.id));
    expect(box.x + box.width).toBeLessThan((await visibleBox(page.locator("aside[data-task-pane]"))).x);
    await expect(rail(task.id).locator(".prood-timeline-locator")).toBeHidden();
    await page.locator("[data-task-pane-close]").click();
    await expect(rail(task.id)).toBeFocused();
    if (task === future) {
      await expect(page.locator('[data-timeline-month="2030-12"]')).toHaveCount(1);
      await expect(page.locator('[data-timeline-month="2031-01"]')).toHaveCount(1);
    }
  }
  await expect(page.locator('[data-timeline-day="2024-02-29"]')).toHaveCount(1);
  const scroller = page.locator("[data-timeline-scroller]");
  const center = () => scroller.evaluate(el => {
    const band = el.querySelector<HTMLElement>("[data-timeline-month]:nth-of-type(2)") ??
      el.querySelector<HTMLElement>("[data-timeline-month]")!;
    const date = new Date(band.dataset.timelineMonth + "-01T00:00:00Z");
    const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    return date.getTime() / 86400000 + (el.scrollLeft + el.clientWidth / 2 - band.offsetLeft) / (band.offsetWidth / days);
  });
  const before = await center();
  await page.locator('[data-zoom-step="1"]').click();
  await expect(scale).toHaveValue("week");
  await page.locator('[data-zoom-step="-1"]').click();
  await expect(scale).toHaveValue("day");
  await scale.selectOption("week");
  await expect.poll(center).toBeCloseTo(before, 0);
  await scale.selectOption("month");
  await expect.poll(center).toBeCloseTo(before, 0);
  await expect(page.locator('[data-timeline-month="2024-02"]')).toHaveCount(1);
  expect((await visibleBox(page.locator('[data-timeline-month="2024-02"]'))).width).toBe(29 * 7);
  const ticks = await page.locator("[data-timeline-day]").evaluateAll(nodes => nodes.map(n => n.dataset.timelineDay));
  expect(ticks.every(date => new Date(date!).getUTCDay() === 0)).toBe(true);
  for (const level of ["quarter", "half", "year", "month", "day"]) {
    await scale.selectOption(level);
    expect(await scroller.evaluate(el => el.querySelector(".prood-timeline-axis")!.clientWidth >= el.clientWidth)).toBe(true);
  }
  await expect.poll(center).toBeCloseTo(before, 0);
  await assertCleanHealth(page, health);
});

test("Timeline spans Sunday weeks at New Year and clips the band to the visible pane", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Calendar edge", "calendar-edge");
  const project = await createProject(server, jar, ws.id, "Winter");
  const task = await createTask(server, jar, project.id, {
    title: "Handover", startOn: "2026-12-30", dueOn: "2027-01-02",
  });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.clock.setFixedTime(new Date("2026-12-31T12:00:00Z"));
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  await page.locator("[data-timeline-today]").click();
  await page.locator("[data-timeline-scale]").selectOption("week");
  await expect(page.locator('[data-timeline-day="2026-12-27"]')).toHaveText("W1 12/27–1/2");
  await expect(page.locator('[data-timeline-day="2027-01-03"]')).toHaveText("W2 1/3–1/9");
  const bar = page.locator('[data-timeline-bar="' + task.id + '"]');
  await bar.click({ modifiers: ["Meta"] });
  const label = page.locator(".prood-timeline-band-label");
  await expect(label).toContainText(/2026.*2027/);
  await expect(page.locator(".prood-timeline-band")).toHaveCSS("width", "72px");
  await bar.press("Enter");
  await expect(page.locator("[data-task-pane-close]")).toBeVisible();
  await page.locator("[data-task-pane-close]").click();
  await page.locator("[data-timeline-pan=next]").click();
  await expect(label).toHaveClass(/starts-before/);
  await expect(label).toBeInViewport({ ratio: 1 });
  await page.locator("[data-timeline-pan=prev]").click();
  await expect(label).not.toHaveClass(/starts-before|ends-after/);
  await page.locator("[data-timeline-scale]").selectOption("day");
  await expect(page.locator(".prood-timeline-band")).toHaveCSS("width", "144px");
});

