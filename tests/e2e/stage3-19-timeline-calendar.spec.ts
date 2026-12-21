import { expect, test, type Locator, type Page } from "@playwright/test";
import { createSystemIdGenerator } from "@prood/application";
import type {
  CreateWorkspaceResponse,
  MeResponse,
  ProjectResponse,
  TaskDependencyResponse,
  TaskResponse,
} from "@prood/contracts";
import { addDaysToIsoDate, formatDateInTimezone } from "@prood/domain";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  VIEWER_EMAIL,
  USER_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
  toggleSidebarTheme,
  type E2EServer,
} from "./helpers.js";

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

interface PageHealth {
  cspViolations: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

async function attachHealthListeners(page: Page): Promise<PageHealth> {
  const health: PageHealth = {
    cspViolations: [],
    consoleErrors: [],
    pageErrors: [],
  };
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as Record<string, unknown>).__proodCspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(
        `${event.violatedDirective} :: ${event.blockedURI || event.sourceFile || "inline"}`,
      );
    });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      health.consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    health.pageErrors.push(String(err));
  });
  return health;
}

async function assertCleanHealth(page: Page, health: PageHealth): Promise<void> {
  const csp = await page.evaluate(() => {
    return (
      ((window as unknown as Record<string, unknown>).__proodCspViolations as
        | string[]
        | undefined) ?? []
    );
  });
  expect(csp, "Expected zero CSP violations").toEqual([]);
  expect(health.consoleErrors, "Expected zero console errors").toEqual([]);
  expect(health.pageErrors, "Expected zero page errors").toEqual([]);
}

async function signIn(
  page: Page,
  baseURL: string,
  email: string,
  password: string,
  health?: PageHealth,
): Promise<void> {
  await page.goto(baseURL);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await expect(page.locator("[data-nav-view='timeline']")).toBeVisible();
  // Clear expected unauthenticated GET /api/v1/me 401 logged before sign-in
  if (health) {
    health.consoleErrors.length = 0;
  }
}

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
  const long = await seed({ title: "スマートフォン向けナビゲーションの設計", startOn: day(0), dueOn: day(4) });
  const dep = await api<TaskDependencyResponse>(server.baseURL, "/api/v1/tasks/" + due.id + "/dependencies", {
    method: "POST", jar, json: { type: "blocks", targetTaskId: milestone.id },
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
  expect((await bar(long.id).locator(".prood-timeline-title").boundingBox())!.height).toBe(24);
  expect((await bar(one.id).locator(".prood-timeline-title").boundingBox())!.width).toBeGreaterThan(55);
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
  const target = (await check.boundingBox())!;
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
  await bar(a.id).hover();
  await check(a.id).click();
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveText("Mark complete");
  await bar(a.id).hover();
  await check(a.id).click();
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
  expect(reopened.statusId).not.toEqual(done.id);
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
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline controls", "timeline-controls");
  const project = await createProject(server, jar, ws.id, "Studio");
  const today = formatDateInTimezone(new Date(), "UTC");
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
  expect(Math.abs((await tool("filter").boundingBox())!.y - (await tool("add").boundingBox())!.y)).toBeLessThan(4);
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
  const pos = (await bar.boundingBox())!;
  await page.mouse.move(pos.x + 18, pos.y + 13);
  await page.mouse.down();
  await page.mouse.move(pos.x + 18, (await target.boundingBox())!.y + 20, { steps: 5 });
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
  expect((await text.boundingBox())!.x).toBeGreaterThan((await bar(marker.id).boundingBox())!.x + 36);

  for (const task of [future, distant]) {
    await rail(task.id).click();
    await expect(page.locator("[data-task-pane-start]")).toHaveValue(task.startOn!);
    await expect(page.locator("[data-task-pane-due]")).toHaveValue(task.dueOn!);
    await expect(bar(task.id)).toBeInViewport({ ratio: 1 });
    const box = (await bar(task.id).boundingBox())!;
    expect(box.x + box.width).toBeLessThan((await page.locator("aside[data-task-pane]").boundingBox())!.x);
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
  expect((await page.locator('[data-timeline-month="2024-02"]').boundingBox())!.width).toBe(29 * 7);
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
  await page.locator("[data-timeline-pan=next]").click();
  await expect(label).toHaveClass(/starts-before/);
  await expect(label).toBeInViewport({ ratio: 1 });
  await page.locator("[data-timeline-pan=prev]").click();
  await expect(label).not.toHaveClass(/starts-before|ends-after/);
  await page.locator("[data-task-pane-close]").click();
  await page.locator("[data-timeline-scale]").selectOption("day");
  await expect(page.locator(".prood-timeline-band")).toHaveCSS("width", "144px");
});

test("Timeline moves selected bars together and preserves their dates in task details", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Grouped schedules", "grouped-schedules");
  const project = await createProject(server, jar, ws.id, "Release");
  const today = formatDateInTimezone(new Date(), "UTC");
  const day = (offset: number) => addDaysToIsoDate(today, offset);
  const first = await createTask(server, jar, project.id, { title: "Plan", startOn: day(0), dueOn: day(1) });
  const second = await createTask(server, jar, project.id, { title: "Build", startOn: day(4), dueOn: day(7) });
  const control = await createTask(server, jar, project.id, { title: "Review deadline", dueOn: day(6) });
  const url = `/api/v1/projects/${project.id}/tasks/bulk`;
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=timeline`);
  const bar = (id: string) => page.locator(`[data-timeline-bar="${id}"]`);
  await page.locator("[data-timeline-today]").click();
  await expect.poll(() => page.locator("[data-timeline-scroller]").evaluate(el => el.scrollLeft)).toBeGreaterThan(0);

  const band = page.locator(".prood-timeline-band");
  const dates = async (start: number, end: number) => {
    await expect(band).toBeVisible();
    await expect(band).toHaveAttribute("data-start-on", day(start));
    await expect(band).toHaveAttribute("data-due-on", day(end));
    await expect(band).toHaveCSS("width", (end - start + 1) * 36 + "px");
  };
  await bar(control.id).hover();
  await dates(6, 6);
  await page.mouse.move(1, 1);
  await expect(band).toBeHidden();
  await bar(first.id).focus();
  await dates(0, 1);
  const ordered = page.locator("[data-timeline-bar]");
  await ordered.first().click({ modifiers: ["Control"] });
  await ordered.last().click({ modifiers: ["Shift"] });
  await expect(page.locator('[data-timeline-bar][aria-pressed="true"]')).toHaveCount(3);
  await bar(control.id).click({ modifiers: ["Meta"] });
  await expect(bar(control.id)).toHaveAttribute("aria-pressed", "false");
  await dates(0, 7);
  await bar(first.id).click({ modifiers: ["Meta"] });
  await dates(4, 7);
  await bar(first.id).click({ modifiers: ["Meta"] });
  await dates(0, 7);
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "PATCH" || (req.method() === "POST" && req.url().endsWith(url))) writes.push(req.url());
  });
  const left = (id: string) => bar(id).evaluate(el => (el as HTMLElement).offsetLeft);
  const originalFirst = await left(first.id);
  const originalSecond = await left(second.id);
  const startDrag = async () => {
    const box = (await bar(first.id).boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 72, y, { steps: 5 });
    await expect(page.locator(".prood-timeline-date-preview")).toContainText("+2");
    await dates(2, 9);
    expect(await left(first.id)).toBe(originalFirst + 72);
    expect(await left(second.id)).toBe(originalSecond + 72);
    expect(writes).toHaveLength(0);
  };
  await startDrag();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await dates(0, 7);
  expect(await left(first.id)).toBe(originalFirst);
  expect(await left(second.id)).toBe(originalSecond);
  await startDrag();
  const saved = page.waitForResponse(res => res.url().endsWith(url) && res.request().method() === "POST");
  await page.mouse.up();
  expect((await saved).status()).toBe(200);
  expect(writes).toHaveLength(1);

  // One outdated member must reject the entire request, including the up-to-date control.
  const stale = await api(server.baseURL, url, { method: "POST", jar, json: {
    action: "shiftSchedule", taskIds: [control.id, first.id],
    scheduleShift: { days: -3, expectedVersions: { [control.id]: control.version, [first.id]: first.version } },
  } });
  expect(stale.status).toBe(409);
  await page.reload();
  for (const [task, start, end, width] of [
    [first, day(2), day(3), 72], [second, day(6), day(9), 144], [control, "", day(6), 36],
  ] as const) {
    await expect(bar(task.id)).toHaveAttribute("data-start-on", start);
    await expect(bar(task.id)).toHaveAttribute("data-due-on", end);
    const box = (await bar(task.id).boundingBox())!;
    const tick = (await page.locator(`[data-timeline-day="${start || end}"]`).boundingBox())!;
    expect(box.x).toBeCloseTo(tick.x, 0);
    expect(box.width).toBe(width);
    await bar(task.id).press("Enter");
    await expect(page.locator("[data-task-pane-start]")).toHaveValue(start);
    await expect(page.locator("[data-task-pane-due]")).toHaveValue(end);
    await page.locator("[data-task-pane-close]").click();
  }
});

test("Timeline creates a one-day task in the clicked cell and section", async ({ page }, testInfo) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline entry", "timeline-entry");
  const project = await createProject(server, jar, ws.id, "Launch");
  const tasksUrl = `/api/v1/projects/${project.id}/tasks`;
  async function section(name: string) {
    const res = await api<{ section: { id: string } }>(server!.baseURL, `/api/v1/projects/${project.id}/sections`,
      { method: "POST", jar, json: { name } });
    expect(res.status).toBe(201);
    return res.data.section.id;
  }
  await section("Plan");
  const build = await section("Build");
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=timeline`);
  const header = page.locator(`[data-timeline-section="${build}"]`);
  await expect(header).toBeVisible();
  await page.locator("[data-timeline-today]").click();
  const today = (await page.locator("[data-schedule-today]").getAttribute("data-schedule-today"))!;
  const day = addDaysToIsoDate(today, 5);
  const tick = page.locator(`[data-timeline-day="${day}"]`);
  const field = page.getByRole("textbox", { name: new RegExp(`Build.*${day}`) });
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith(tasksUrl)) writes.push(req.postData()!);
  });
  async function clickCell(row: Locator, column = tick) {
    await expect.poll(() => page.locator("[data-timeline-scroller]").evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    const y = await row.evaluate(el => { const r = el.getBoundingClientRect(); return r.y + r.height / 2; });
    const x = await column.evaluate(el => { const r = el.getBoundingClientRect(); return r.x + r.width / 2; });
    await page.mouse.click(x, y);
  }
  // Exercise the same mounted cell listeners after an axis change.
  await page.locator("[data-timeline-scale]").selectOption("week");
  await page.locator("[data-timeline-scale]").selectOption("day");
  await page.locator("[data-timeline-pan=prev]").click();
  await page.locator("[data-timeline-pan=next]").click();
  await clickCell(header);
  await expect(field).toBeFocused();
  await field.press("Enter");
  await expect(field).toHaveCount(0);
  await clickCell(header);
  await field.fill("cancel me");
  await field.press("Escape");
  await expect(field).toHaveCount(0);
  expect(writes).toHaveLength(0);

  await clickCell(header);
  await field.fill("Release review");
  await field.evaluate(input => input.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", bubbles: true, cancelable: true, isComposing: true,
  })));
  await expect(field).toBeFocused();
  expect(writes).toHaveLength(0);
  await testInfo.attach("timeline-cell-entry", {
    body: await page.locator(".prood-timeline-split").screenshot(), contentType: "image/png",
  });
  // Keep the entered name and the idempotency key when retrying a failed save.
  await page.route(`**${tasksUrl}`, route => route.fulfill({ status: 503, json: { error: { messageKey: "error.generic" } } }), { times: 1 });
  await field.press("Enter");
  await expect(page.locator(".prood-schedule-notice")).toBeVisible();
  await expect(field).toHaveValue("Release review");
  const saved = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith(tasksUrl));
  await field.press("Enter");
  const response = await saved;
  expect(response.status()).toBe(201);
  const task = (await response.json() as TaskResponse).task;
  expect(task).toMatchObject({ title: "Release review", sectionId: build, startOn: day, dueOn: day });
  await expect(field).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(JSON.parse(writes[0]!)).toEqual(JSON.parse(writes[1]!));
  const bar = page.locator(`[data-timeline-bar="${task.id}"]`);
  await expect(bar).toBeVisible();
  await page.reload();
  await expect(bar).toHaveAttribute("data-start-on", day);
  await expect(bar).toHaveAttribute("data-due-on", day);
  await expect(page.locator(`[data-timeline-lane="${task.id}"]`)).toHaveAttribute("data-section-id", build);
  const offset = await bar.evaluate((el, day) => el.getBoundingClientRect().left
    - document.querySelector(`[data-timeline-day="${day}"]`)!.getBoundingClientRect().left, day);
  expect(offset).toBeCloseTo(0, 0);
  await bar.press("Enter");
  await expect(page.locator("[data-task-pane-start]")).toHaveValue(day);
  await expect(page.locator("[data-task-pane-due]")).toHaveValue(day);
  await expect(page.locator("[data-task-pane-section]")).toHaveValue(build);
  await page.locator("[data-task-pane-close]").click();

  // A blank day alongside an existing bar also belongs to that task's section.
  const nextDay = addDaysToIsoDate(day, 2);
  await page.locator("[data-timeline-today]").click();
  await clickCell(bar, page.locator(`[data-timeline-day="${nextDay}"]`));
  const nextInput = page.getByRole("textbox", { name: new RegExp(`Build.*${nextDay}`) });
  await expect(nextInput).toBeFocused();
  await nextInput.fill("Follow-up");
  const blurSave = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith(tasksUrl));
  await clickCell(header);
  expect((await (await blurSave).json()).task).toMatchObject({ title: "Follow-up", sectionId: build, startOn: nextDay, dueOn: nextDay });
  await expect(page.locator(".prood-timeline-cell-input")).toHaveCount(0);
  expect(writes).toHaveLength(3);
});

test("Timeline draws a new task range in an empty cell and persists its section and dates", async ({ page }, testInfo) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Release timeline", "release-timeline");
  const project = await createProject(server, jar, ws.id, "Release");
  const tasksUrl = `/api/v1/projects/${project.id}/tasks`;
  const section = await api<{ section: { id: string } }>(server.baseURL, `/api/v1/projects/${project.id}/sections`, {
    method: "POST", jar, json: { name: "Build" },
  });
  expect(section.status).toBe(201);
  const build = section.data.section.id;
  const today = formatDateInTimezone(new Date(), "UTC");
  const anchor = await createTask(server, jar, project.id, { title: "Kickoff", sectionId: build, startOn: today, dueOn: today });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=timeline`);
  const bar = (id: string) => page.locator(`[data-timeline-bar="${id}"]`);
  const posts: string[] = [];
  const patches: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith(tasksUrl)) posts.push(req.url());
    if (req.method() === "PATCH") patches.push(req.url());
  });
  const start = addDaysToIsoDate(today, 3);
  const end = addDaysToIsoDate(today, 7);
  const tip = page.locator(".prood-timeline-date-preview");
  const input = page.locator(".prood-timeline-cell-input");
  async function drag(first: string, last: string) {
    await expect(bar(anchor.id)).toBeVisible();
    await page.locator("[data-timeline-today]").click();
    await expect.poll(() => page.locator("[data-timeline-scroller]").evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    const center = (date: string) => page.locator(`[data-timeline-day="${date}"]`).evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left + r.width / 2;
    });
    const y = await bar(anchor.id).evaluate(el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; });
    await page.mouse.move(await center(first), y);
    await page.mouse.down();
    await page.mouse.move(await center(last), y, { steps: 8 });
    await expect(tip).toContainText(start);
    await expect(tip).toContainText(end);
    const preview = page.locator(`[data-timeline-lane="${anchor.id}"] .prood-timeline-range-preview`);
    await expect(preview).toBeVisible();
    await expect(preview).toHaveCSS("width", "180px");
    await expect(input).toHaveCount(0);
    expect(posts).toHaveLength(0);
  }
  await drag(start, end);
  await testInfo.attach("new-task-range", { body: await page.locator(".prood-timeline-split").screenshot(), contentType: "image/png" });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(tip).toHaveCount(0);
  await expect(input).toHaveCount(0);

  await drag(end, start);
  await page.mouse.up();
  await expect(input).toBeFocused();
  await expect(input).toHaveAccessibleName(new RegExp(`Build.*${start}.*${end}`));
  await expect(page.locator(".prood-timeline-cell-day")).toHaveCSS("width", "180px");
  await input.fill("Release preparation");
  expect(posts).toHaveLength(0);
  const saved = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith(tasksUrl));
  await input.press("Enter");
  const res = await saved;
  expect(res.status()).toBe(201);
  const task = (await res.json() as TaskResponse).task;
  expect(task).toMatchObject({ title: "Release preparation", sectionId: build, startOn: start, dueOn: end });
  await expect(bar(task.id)).toBeVisible();
  await page.reload();
  const block = bar(task.id);
  await expect(block).toHaveAttribute("data-start-on", start);
  await expect(block).toHaveAttribute("data-due-on", end);
  await expect(block).toHaveCSS("width", "180px");
  await expect(page.locator(`[data-timeline-lane="${task.id}"]`)).toHaveAttribute("data-section-id", build);
  await block.press("Enter");
  await expect(page.locator("[data-task-pane-section]")).toHaveValue(build);
  await expect(page.locator("[data-task-pane-start]")).toHaveValue(start);
  await expect(page.locator("[data-task-pane-due]")).toHaveValue(end);
  expect(posts).toHaveLength(1);
  expect(patches).toHaveLength(0);
});

test("Timeline keeps the sort menu and keyboard focus when a late realtime connection refreshes tasks", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Sort refresh", "sort-refresh");
  const project = await createProject(server, jar, ws.id, "Timeline");
  const today = formatDateInTimezone(new Date(), "UTC");
  await createTask(server, jar, project.id, { title: "Later", dueOn: addDaysToIsoDate(today, 3) });
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);

  // Force the first snapshot to precede SSE ready. The catch-up read must
  // update the bars without interrupting an in-progress sort selection.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/workspaces/${ws.id}/events*`, async route => {
    await gate;
    await route.continue();
  });
  const trigger = page.locator("[data-timeline-tool=sort]");
  const due = page.locator("[data-timeline-sort=due]");
  try {
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
    await page.locator("[data-timeline-layout]").selectOption("compact");
    await trigger.click();
    await due.focus();
    const earlier = await createTask(server, jar, project.id, { title: "Earlier", dueOn: today });
    release();
    await expect(page.locator(`[data-timeline-bar="${earlier.id}"]`)).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(due).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toHaveAttribute("data-sorted", "due");
    await expect(page.locator("[data-timeline-bar]").first()).toHaveAttribute("data-timeline-bar", earlier.id);
  } finally {
    release();
  }
  await assertCleanHealth(page, health);
});

test("Compact Timeline sorts overlapping bars without backfilling earlier rows or writing the list order", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Compact sort", "compact-sort");
  const project = await createProject(server, jar, ws.id, "Launch");
  const person = async (name: string) => {
    const member = await inviteUser(server!, jar, ws.id, name + "@example.com", "member");
    return (await api<MeResponse>(server!.baseURL, "/api/v1/me", { jar: member })).data.user.id;
  };
  const zoe = await person("Zoe");
  const alice = await person("Alice");
  const admin = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
  const today = formatDateInTimezone(new Date(), "UTC");
  const day = (n: number) => addDaysToIsoDate(today, n);
  const seed = (title: string, start: number | null, due: number | null, assigneeId?: string) =>
    createTask(server!, jar, project.id, {
      title, startOn: start === null ? null : day(start), dueOn: due === null ? null : day(due), assigneeId,
    });
  const a = await seed("Copy", 0, 9, zoe);
  const b = await seed("Artwork", 1, 7, alice);
  const c = await seed("Review", 2, 5, admin);
  const tie = await seed("Unassigned", 2, 5);
  const later = await seed("Launch", 11, 14);
  const deadline = await seed("Due", null, 4);
  const open = await seed("Open", 3, null);
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const view = page.locator("[data-timeline-layout]");
  const button = page.locator("[data-timeline-tool=sort]");
  const bar = (id: string) => page.locator('[data-timeline-bar="' + id + '"]');
  const order = () => page.locator("[data-timeline-bar]").evaluateAll(nodes => nodes.map(el => el.getAttribute("data-timeline-bar")));
  const tracks = () => page.locator("[data-timeline-bar]").evaluateAll(nodes =>
    nodes.map(el => [el.getAttribute("data-timeline-bar"), el.getAttribute("data-track")]));
  const choose = async (key: string) => {
    await button.click();
    await page.locator('[data-timeline-sort="' + key + '"]').click();
    await expect(button).toBeFocused();
    await expect(view).toHaveValue("compact");
  };
  await expect(bar(a.id)).toBeVisible();
  const saved = await order();
  const writes: string[] = [];
  page.on("request", r => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(r.method()) && r.url().includes("/api/")) writes.push(r.url());
  });
  await view.selectOption("compact");
  const automatic = await tracks();
  const x = (id: string) => bar(id).evaluate(el => el.getBoundingClientRect().x);
  const left = await x(a.id);
  await button.click();
  await expect(page.locator("[data-timeline-sort=manual]")).toHaveText("None");
  await expect(page.locator("[data-list-panel=sort]")).toContainText("may add rows");
  await page.keyboard.press("Escape");
  await choose("assignee");
  await expect(button).toHaveAccessibleName(/Assignee/);
  await button.click();
  await expect(page.locator("[data-timeline-sort=assignee]")).toBeFocused();
  await page.keyboard.press("Escape");
  const assignees = [b.id, c.id, a.id, tie.id, later.id, deadline.id, open.id];
  expect(await order()).toEqual(assignees);
  expect(await x(a.id)).toBe(left);
  const y = (id: string) => bar(id).evaluate(el => el.getBoundingClientRect().y);
  expect(await y(b.id)).toBeLessThan(await y(c.id));
  expect(await y(c.id)).toBeLessThan(await y(a.id));
  expect(await y(tie.id)).toBe(await y(later.id));
  await bar(b.id).hover();
  await expect(page.locator(".prood-timeline-hover-date")).toContainText("Alice");
  await bar(tie.id).hover();
  await expect(page.locator(".prood-timeline-hover-date")).toContainText("Unassigned");
  await choose("due");
  expect(await order()).toEqual([deadline.id, c.id, tie.id, b.id, a.id, later.id, open.id]);
  await choose("start");
  expect(await order()).toEqual([a.id, b.id, c.id, tie.id, open.id, later.id, deadline.id]);
  await choose("assignee");
  expect(await order()).toEqual(assignees);
  await view.selectOption("list");
  expect(await order()).toEqual(assignees);
  await view.selectOption("compact");
  await choose("manual");
  expect(await tracks()).toEqual(automatic);
  await view.selectOption("list");
  expect(await order()).toEqual(saved);
  expect(writes).toEqual([]);

  // Move the earliest deadline past the tied tasks. Even before the PATCH
  // resolves, the new date must determine the row, not the previous date.
  await view.selectOption("compact");
  await choose("due");
  const path = "/api/v1/tasks/" + deadline.id;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**" + path, async route => {
    if (route.request().method() === "PATCH") await gate;
    await route.continue();
  });
  const box = (await bar(deadline.id).boundingBox())!;
  const response = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "PATCH");
  const after = [c.id, tie.id, deadline.id, b.id, a.id, later.id, open.id];
  try {
    await page.mouse.move(box.x + 18, box.y + 13);
    await page.mouse.down();
    await page.mouse.move(box.x + 18 + 72, box.y + 13, { steps: 6 });
    await page.mouse.up();
    await expect(bar(deadline.id)).toHaveAttribute("data-due-on", day(6));
    expect(await order()).toEqual(after);
  } finally {
    release();
  }
  expect((await response).ok()).toBe(true);
  await page.reload();
  await expect(view).toHaveValue("compact");
  await choose("due");
  expect(await order()).toEqual(after);
  await expect(bar(deadline.id)).toHaveAttribute("data-start-on", "");
  await expect(bar(deadline.id)).toHaveAttribute("data-due-on", day(6));
  await assertCleanHealth(page, health);
});

test("Compact Timeline keeps sorted children within their section and uses the saved destination for drops", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Sorted tree", "sorted-tree");
  const project = await createProject(server, jar, ws.id, "Studio");
  const section = async (name: string) => (await api<{ section: { id: string } }>(
    server!.baseURL, "/api/v1/projects/" + project.id + "/sections", { method: "POST", jar, json: { name } },
  )).data.section.id;
  const plan = await section("Plan");
  const build = await section("Build");
  const today = formatDateInTimezone(new Date(), "UTC");
  const day = (n: number) => addDaysToIsoDate(today, n);
  const seed = (title: string, start: number, due: number, extra: Record<string, unknown>) =>
    createTask(server!, jar, project.id, { title, startOn: day(start), dueOn: day(due), ...extra });
  const first = await seed("Brief", 0, 2, { sectionId: plan });
  const parent = await seed("Design", 1, 6, { sectionId: plan });
  const later = await seed("Assets", 3, 5, { parentTaskId: parent.id });
  const earlier = await seed("Sketch", 0, 1, { parentTaskId: parent.id });
  const hidden = await seed("Done", 2, 4, { parentTaskId: parent.id, statusId: project.statuses.find(s => s.category === "done")!.id });
  const move = await seed("Review", 7, 9, { sectionId: plan });
  const lastByDate = await seed("Publish", 0, 10, { sectionId: build });
  const lastManual = await seed("Code", 0, 3, { sectionId: build });
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const view = page.locator("[data-timeline-layout]");
  const bar = (id: string) => page.locator('[data-timeline-bar="' + id + '"]');
  const bars = page.locator("[data-timeline-bar]");
  const order = () => bars.evaluateAll(nodes => nodes.map(el => el.getAttribute("data-timeline-bar")));
  await view.selectOption("compact");
  await page.locator("[data-timeline-tool=sort]").click();
  await page.locator("[data-timeline-sort=due]").click();
  const expected = [first.id, parent.id, earlier.id, hidden.id, later.id, move.id, lastManual.id, lastByDate.id];
  expect(await order()).toEqual(expected);
  await page.locator("[data-timeline-tool=filter]").click();
  await page.locator("[data-quick-filter=incomplete]").click();
  await expect(bar(hidden.id)).toHaveCount(0);
  expect(await order()).toEqual(expected.filter(id => id !== hidden.id));
  const fold = page.locator('[data-timeline-bar-fold="' + parent.id + '"]');
  await fold.click();
  expect(await order()).toEqual([first.id, parent.id, move.id, lastManual.id, lastByDate.id]);
  await fold.click();
  await page.locator("[data-timeline-clear]").click();
  await expect(bar(hidden.id)).toHaveCount(1);
  expect(await order()).toEqual(expected);
  const moves: string[] = [];
  page.on("request", r => { if (r.url().endsWith("/reorder")) moves.push(r.url()); });
  const drag = async (id: string) => {
    const source = (await bar(move.id).boundingBox())!;
    const target = (await bar(id).boundingBox())!;
    await page.mouse.move(source.x + 50, source.y + 13);
    await page.mouse.down();
    await page.mouse.move(source.x + 50, target.y + 13, { steps: 6 });
  };
  await drag(first.id);
  await expect(page.locator(".prood-timeline-insertion")).toBeHidden();
  await page.mouse.up();
  expect(moves).toEqual([]);
  await drag(lastByDate.id);
  await expect(page.locator(".prood-timeline-insertion")).toHaveText("Build");
  const saved = page.waitForResponse(r => r.url().endsWith("/tasks/" + move.id + "/reorder"));
  await page.mouse.up();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ sectionId: build, beforeTaskId: lastManual.id });
  await expect.poll(order).toEqual([first.id, parent.id, earlier.id, hidden.id, later.id, lastManual.id, move.id, lastByDate.id]);
  await page.reload();
  await expect(view).toHaveValue("compact");
  await expect(page.locator('[data-timeline-lane="' + move.id + '"]')).toHaveAttribute("data-section-id", build);
  await expect(bar(move.id)).toHaveAttribute("data-start-on", day(7));
  await expect(bar(move.id)).toHaveAttribute("data-due-on", day(9));
  await view.selectOption("list");
  expect((await order()).slice(-3)).toEqual([lastByDate.id, lastManual.id, move.id]);
  expect(moves).toHaveLength(1);
  await assertCleanHealth(page, health);
});

test("Compact Timeline packs inclusive dates, keeps the list order and restores the view without writes", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Track layout", "timeline-layout");
  const project = await createProject(server, jar, ws.id, "Planning");
  const today = formatDateInTimezone(new Date(), "UTC");
  const day = (n: number) => addDaysToIsoDate(today, n);
  const seed = (title: string, a: number, b: number) =>
    createTask(server!, jar, project.id, { title, startOn: day(a), dueOn: day(b) });
  const late = await seed("Late", 5, 7);
  const early = await seed("Early", 0, 2);
  const overlap = await seed("Same day", 2, 4);
  const short = await seed("Review approval", 9, 9);
  const milestone = await createTask(server, jar, project.id, { title: "Ship", dueOn: day(10), taskKind: "milestone" });
  const parent = await createTask(server, jar, project.id, { title: "Undated parent" });
  const child = await createTask(server, jar, project.id, {
    title: "Nested", parentTaskId: parent.id, startOn: today, dueOn: day(2),
  });
  const undated = await createTask(server, jar, project.id, { title: "Backlog" });
  const health = await attachHealthListeners(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const view = page.locator("[data-timeline-layout]");
  const rows = page.locator("[data-timeline-row]");
  const order = () => rows.evaluateAll(nodes => nodes.map(node => node.dataset.timelineRow));
  const bar = (id: string) => page.locator('[data-timeline-bar="' + id + '"]');
  const y = async (id: string) => {
    const loc = bar(id);
    await expect(loc).toBeVisible();
    return loc.evaluate(el => el.getBoundingClientRect().top);
  };
  await expect(rows).toHaveCount(8);
  await expect(view).toHaveValue("list");
  const saved = await order();
  const writes: string[] = [];
  page.on("request", req => {
    if (["POST", "PATCH", "DELETE", "PUT"].includes(req.method()) && /\/(tasks|sections)(\/|$)/.test(req.url())) writes.push(req.url());
  });
  await view.selectOption("compact");
  await expect(page.locator("[data-timeline-track]")).toHaveCount(4);
  expect(await y(early.id)).toBe(await y(late.id));
  expect(await y(early.id)).toBeLessThan(await y(overlap.id));
  expect(await y(short.id)).not.toBe(await y(milestone.id));
  await expect(bar(milestone.id).locator(".prood-timeline-milestone-diamond")).toHaveCount(1);
  await expect(rows.filter({ hasText: "Backlog" })).toHaveCount(0);
  const fold = page.locator('[data-timeline-fold="' + parent.id + '"]');
  await fold.click();
  await expect(bar(child.id)).toHaveCount(0);
  await fold.click();
  await expect(bar(child.id)).toHaveCount(1);
  await page.locator("[data-timeline-scale]").selectOption("month");
  expect(await y(early.id)).not.toBe(await y(late.id));
  await page.locator("[data-timeline-scale]").selectOption("day");
  await page.reload();
  await expect(view).toHaveValue("compact");
  await expect(bar(early.id)).toBeInViewport();
  await expect.poll(async () => (await y(early.id)) - (await y(late.id))).toBe(0);
  await view.selectOption("list");
  await expect(rows).toHaveCount(8);
  expect(await order()).toEqual(saved);
  expect(writes).toEqual([]);
  await view.selectOption("compact");
  await page.locator("[data-timeline-tray]").click();
  const source = page.locator('[data-timeline-unscheduled="' + undated.id + '"]');
  const target = page.locator('[data-timeline-day="' + day(13) + '"]');
  const placed = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/tasks/" + undated.id));
  await source.dragTo(target);
  expect((await placed).ok()).toBe(true);
  await expect(bar(undated.id)).toHaveAttribute("data-start-on", day(13));
  await expect(bar(undated.id)).toHaveAttribute("data-due-on", day(13));

  // Extending the second bar onto the first bar's end day must move it
  // to another track. With adjacent dates, the original track is free.
  const resize = async (days: number) => {
    await bar(late.id).hover();
    const grip = await bar(late.id).locator('[data-timeline-resize="start"]').evaluate(el => el.getBoundingClientRect().toJSON());
    const y = grip.y + grip.height / 2;
    await page.mouse.move(grip.x + grip.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 36 * days, y, { steps: 5 });
    const applied = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/tasks/" + late.id));
    await page.mouse.up();
    expect((await applied).ok()).toBe(true);
  };
  await page.reload();
  await expect(view).toHaveValue("compact");
  await resize(-3);
  await expect(bar(late.id)).toHaveAttribute("data-start-on", day(2));
  expect(await y(late.id)).not.toBe(await y(early.id));
  await page.reload();
  await expect(bar(late.id)).toHaveAttribute("data-start-on", day(2));
  await resize(1);
  await expect(bar(late.id)).toHaveAttribute("data-start-on", day(3));
  expect(await y(late.id)).toBe(await y(early.id));
  await assertCleanHealth(page, health);
});

test("Compact Timeline uses packed coordinates for linking, multi-drag, section drops and empty cells", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Packed timeline", "timeline-packed");
  const project = await createProject(server, jar, ws.id, "Schedule");
  const section = async (name: string) => {
    const res = await api<{ section: { id: string } }>(server!.baseURL, "/api/v1/projects/" + project.id + "/sections", {
      method: "POST", jar, json: { name },
    });
    return res.data.section.id;
  };
  const plan = await section("Plan");
  const build = await section("Build");
  const today = formatDateInTimezone(new Date(), "UTC");
  const day = (n: number) => addDaysToIsoDate(today, n);
  const seed = (title: string, start: number, sectionId: string) =>
    createTask(server!, jar, project.id, { title, startOn: day(start), dueOn: day(start + 2), sectionId });
  const a = await seed("Draft", 0, plan);
  const b = await seed("Review", 5, plan);
  const c = await seed("Build code", 10, build);
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const view = page.locator("[data-timeline-layout]");
  const bar = (id: string) => page.locator('[data-timeline-bar="' + id + '"]');
  const lane = (id: string) => page.locator('[data-timeline-lane="' + id + '"]');
  const center = async (loc: Locator) => {
    const box = (await loc.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const start = async (loc: Locator) => {
    const p = await center(loc);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    return p;
  };
  await view.selectOption("compact");
  await page.locator("[data-timeline-today]").click();
  expect((await center(bar(a.id))).y).toBe((await center(bar(b.id))).y);
  await bar(b.id).hover();
  const port = lane(b.id).locator('[data-timeline-connector="end"]');
  await expect(port).toHaveCSS("opacity", "1");
  await start(port);
  const dest = await center(bar(c.id));
  await page.mouse.move(dest.x, dest.y, { steps: 6 });
  await expect(bar(c.id)).toHaveAttribute("data-link-target", "valid");
  await page.mouse.up();
  const link = page.locator('[data-timeline-dep][data-blocker-task-id="' + b.id + '"][data-blocked-task-id="' + c.id + '"]');
  await expect(link).toHaveCount(1);
  await bar(a.id).click({ modifiers: ["Control"] });
  await bar(b.id).click({ modifiers: ["Control"] });
  // Repack while selected, then verify both the visible line and its interactive stroke.
  const original = await link.getAttribute("d");
  const hit = page.locator("[data-timeline-dep-hit]");
  const scale = page.locator("[data-timeline-scale]");
  await scale.focus();
  await scale.selectOption("month");
  await expect(scale).toBeFocused();
  await expect(link).not.toHaveAttribute("d", original!);
  await expect(hit).toHaveAttribute("d", (await link.getAttribute("d"))!);
  expect((await center(bar(a.id))).y).not.toBe((await center(bar(b.id))).y);
  await scale.selectOption("day");
  await page.locator("[data-timeline-today]").click();
  await expect(hit).toHaveAttribute("d", (await link.getAttribute("d"))!);
  await expect(bar(a.id)).toHaveAttribute("aria-pressed", "true");
  await expect(bar(b.id)).toHaveAttribute("aria-pressed", "true");
  const initial = await start(bar(b.id));
  await page.mouse.move(initial.x + 36, initial.y, { steps: 6 });
  await expect(page.locator(".prood-timeline-date-preview")).toContainText(day(6));
  const bulk = page.waitForResponse(r => r.url().endsWith("/tasks/bulk"));
  await page.mouse.up();
  expect((await bulk).ok()).toBe(true);
  await page.reload();
  await expect(bar(a.id)).toHaveAttribute("data-start-on", day(1));
  await expect(bar(b.id)).toHaveAttribute("data-start-on", day(6));
  await expect(link).toHaveCount(1);
  const cell = await center(page.locator('[data-timeline-day="' + day(16) + '"]'));
  await page.mouse.click(cell.x, (await center(bar(c.id))).y);
  const input = page.locator(".prood-timeline-cell-input");
  await expect(input).toHaveAccessibleName(new RegExp("Build.*" + day(16)));
  await input.fill("Final check");
  const created = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/tasks"));
  await input.press("Enter");
  expect((await (await created).json()).task).toMatchObject({ sectionId: build, startOn: day(16), dueOn: day(16) });
  await expect(input).toHaveCount(0);

  const comments = page.locator("aside[data-task-pane] timeline-kit");
  await bar(b.id).press("Enter");
  await comments.locator("[part~='composer'] textarea").fill("Keep feedback");
  await comments.locator("[part~='submit-button']").click();
  await expect(comments.locator("[part~='comment']")).toContainText("Keep feedback");
  await page.locator("[data-task-pane-close]").click();
  const moves: string[] = [];
  page.on("request", req => { if (req.url().endsWith("/reorder")) moves.push(req.url()); });
  const drag = async (target: Locator) => {
    const p = await start(bar(b.id));
    await page.mouse.move(p.x, (await center(target)).y, { steps: 8 });
  };
  // With the section on the same track as b, move beyond the click threshold
  // while staying inside this section. Dropping here must leave the order alone.
  const same = await start(bar(b.id));
  await page.mouse.move(same.x, same.y + 10, { steps: 5 });
  await page.mouse.up();
  expect(moves).toHaveLength(0);
  await drag(bar(c.id));
  await expect(page.locator(".prood-timeline-insertion")).toHaveText("Build");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(moves).toHaveLength(0);
  await drag(bar(c.id));
  await expect(page.locator(".prood-timeline-insertion")).toHaveAttribute("data-timeline-destination", build);
  const moved = page.waitForResponse(r => r.url().endsWith("/tasks/" + b.id + "/reorder"));
  await page.mouse.up();
  expect((await moved).ok()).toBe(true);
  await page.reload();
  await expect(lane(b.id)).toHaveAttribute("data-section-id", build);
  await expect(lane(a.id)).toHaveAttribute("data-section-id", plan);
  await expect(link).toHaveCount(1);
  await expect(bar(b.id)).toHaveAttribute("data-start-on", day(6));
  await expect(bar(b.id)).toHaveAttribute("data-due-on", day(8));
  expect((await center(bar(b.id))).y).toBe((await center(bar(c.id))).y);
  const endpoints = await link.evaluate(el => {
    const path = el as SVGPathElement;
    const bounds = path.ownerSVGElement!.getBoundingClientRect();
    return [0, path.getTotalLength()].map(length => {
      const point = path.getPointAtLength(length);
      return { x: bounds.left + point.x, y: bounds.top + point.y };
    });
  });
  const firstBox = (await bar(b.id).boundingBox())!;
  const nextBox = (await bar(c.id).boundingBox())!;
  expect(endpoints[0]!.x).toBeCloseTo(firstBox.x + firstBox.width, 0);
  expect(endpoints[1]!.x).toBeCloseTo(nextBox.x, 0);
  expect(endpoints[1]!.y).toBeCloseTo(nextBox.y + nextBox.height / 2, 0);
  const header = page.locator('[data-timeline-section="' + build + '"]');
  await header.click();
  await expect(link).toHaveCount(0);
  await expect(bar(b.id)).toHaveCount(0);
  await header.click();
  await expect(link).toHaveCount(1);
  for (const mode of ["compact", "list"]) {
    await view.selectOption(mode);
    await bar(b.id).press("Enter");
    await expect(page.locator("[data-task-pane-section]")).toHaveValue(build);
    await expect(page.locator("[data-task-pane-start]")).toHaveValue(day(6));
    await expect(page.locator("[data-task-pane-due]")).toHaveValue(day(8));
    await expect(comments.locator("[part~='comment']")).toContainText("Keep feedback");
    await page.locator("[data-task-pane-close]").click();
  }
  expect(moves).toHaveLength(1);
  await assertCleanHealth(page, health);
});

test("Compact Timeline keeps the tray and section targets stable while folding and scheduling children", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Compact families", "compact-families");
  const project = await createProject(server, jar, ws.id, "Design");
  const section = await api<{ section: { id: string } }>(server.baseURL, "/api/v1/projects/" + project.id + "/sections", {
    method: "POST", jar, json: { name: "Research" },
  });
  const sectionId = section.data.section.id;
  const today = formatDateInTimezone(new Date(), "UTC");
  const day = (n: number) => addDaysToIsoDate(today, n);
  const parent = await createTask(server, jar, project.id, { title: "Workshop", sectionId, startOn: today, dueOn: day(4) });
  const child = await createTask(server, jar, project.id, { title: "Summary", parentTaskId: parent.id });
  for (const title of ["Notes", "Interview", "Prototype"]) {
    await createTask(server, jar, project.id, { title, sectionId });
  }
  await createTask(server, jar, project.id, { title: "Approval", startOn: day(2), dueOn: day(6) });
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const view = page.locator("[data-timeline-layout]");
  const tray = page.locator("[data-timeline-tray]");
  const header = page.locator('[data-timeline-section="' + sectionId + '"]');
  const next = page.locator('[data-timeline-section="none"]');
  const fold = page.locator('[data-timeline-bar-fold="' + parent.id + '"]');
  const row = page.locator('[data-timeline-task="' + child.id + '"]');
  const bar = page.locator('[data-timeline-bar="' + parent.id + '"]');
  const top = (loc: Locator) => loc.evaluate(el => el.getBoundingClientRect().top);
  await expect(tray).toContainText("4");
  for (const mode of ["list", "compact"]) {
    await view.selectOption(mode);
    const rect = (await header.boundingBox())!;
    const click = () => page.mouse.click(rect.x + 14, rect.y + rect.height / 2);
    await click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect(tray).toContainText("4");
    expect(await top(header)).toBe(rect.y);
    await click();
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect(next).toHaveAttribute("aria-expanded", "true");
  }
  expect(await top(next) - await top(header)).toBeLessThanOrEqual(96);
  expect(Math.abs(await top(header) - await top(bar))).toBeLessThan(10);
  await expect(fold).toHaveText("1");
  await expect(row).toBeVisible();
  await fold.click();
  await expect(row).toHaveCount(0);
  await expect(fold).toBeFocused();
  await fold.press("ArrowRight");
  await expect(row).toBeVisible();
  await header.click();
  await tray.click();
  const hiddenChild = page.locator('[data-timeline-unscheduled="' + child.id + '"]');
  await expect(hiddenChild).toContainText("Research › Workshop › Summary");
  await hiddenChild.click();
  await expect(row).toBeVisible();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await page.locator("[data-task-pane-close]").click();
  await tray.click();
  const scale = page.locator("[data-timeline-scale]");
  await scale.selectOption("week");
  await expect(page.locator(".prood-timeline-today-badge")).toHaveText(String(Number(today.slice(-2))));
  const first = page.locator("[data-timeline-day]").nth(1);
  await expect(first).toHaveText(/\d.*[–〜～].*\d/);
  const before = (await first.getAttribute("data-timeline-day"))!;
  const width = await page.locator("[data-timeline-scroller]").evaluate(el => el.clientWidth);
  await page.locator("[data-timeline-pan=prev]").click();
  await expect(first).toHaveAttribute("data-timeline-day", addDaysToIsoDate(before, -7 * Math.max(1, Math.floor(width / 126) - 1)));
  await page.locator("[data-timeline-pan=next]").click();
  await expect(first).toHaveAttribute("data-timeline-day", before);
  await scale.selectOption("day");
  await page.locator("[data-timeline-today]").click();
  const saved = page.waitForResponse(res => res.request().method() === "PATCH" && res.url().endsWith("/tasks/" + child.id));
  await row.dragTo(page.locator('[data-timeline-day="' + day(3) + '"]'));
  expect((await (await saved).json()).task).toMatchObject({ parentTaskId: parent.id, startOn: day(3), dueOn: day(3) });
  await page.reload();
  const placed = page.locator('[data-timeline-bar="' + child.id + '"]');
  await expect(placed).toHaveAttribute("data-due-on", day(3));
  await placed.click({ modifiers: ["Control"] });
  await fold.click();
  await expect(placed).toHaveCount(0);
  await expect(page.locator(".prood-timeline-band")).toBeHidden();
  await expect(tray).toContainText("3");
  await header.click();
  await tray.click();
  const notes = page.locator("[data-timeline-unscheduled]").filter({ hasText: "Notes" });
  const notesId = await notes.getAttribute("data-timeline-unscheduled");
  const dropped = page.waitForResponse(res => res.request().method() === "PATCH" && res.url().endsWith("/tasks/" + notesId));
  await notes.dragTo(page.locator('[data-timeline-day="' + day(6) + '"]'));
  expect((await (await dropped).json()).task).toMatchObject({ sectionId, startOn: day(6), dueOn: day(6) });
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(tray).toContainText("2");
  await page.reload();
  await expect(tray).toContainText("2");
  await assertCleanHealth(page, health);
});

test("Timeline folds each subtree independently and filters children without orphan dependency lines", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline tree", "timeline-tree");
  const project = await createProject(server, jar, ws.id, "Planning");
  const today = formatDateInTimezone(new Date(), "UTC");
  const later = addDaysToIsoDate(today, 4);
  const root = await createTask(server, jar, project.id, { title: "Undated parent" });
  const child = await createTask(server, jar, project.id, {
    title: "Outline", parentTaskId: root.id, startOn: today, dueOn: today,
  });
  const leaf = await createTask(server, jar, project.id, {
    title: "Sketch", parentTaskId: child.id, startOn: today, dueOn: today,
  });
  const sibling = await createTask(server, jar, project.id, { title: "Feedback", parentTaskId: root.id });
  const other = await createTask(server, jar, project.id, { title: "Review", startOn: later, dueOn: later });
  const otherChild = await createTask(server, jar, project.id, { title: "Notes", parentTaskId: other.id });
  const link = await api<TaskDependencyResponse>(server.baseURL, "/api/v1/tasks/" + leaf.id + "/dependencies", {
    method: "POST", jar, json: { type: "blocks", targetTaskId: other.id },
  });
  expect(link.status).toBe(201);
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  const fold = (id: string) => page.locator('[data-timeline-fold="' + id + '"]');
  const row = (id: string) => page.locator('[data-timeline-row="' + id + '"]');
  const tray = page.locator("[data-timeline-tray]");
  const lines = page.locator("[data-timeline-dep]");
  const bars = page.locator("[data-timeline-bar]");
  const rows = page.locator("[data-timeline-row]");
  await expect(lines).toHaveCount(1);
  await expect(rows).toHaveCount(6);
  await expect(fold(root.id)).toHaveText("2");
  await expect(fold(child.id)).toHaveText("1");
  await expect(fold(other.id)).toHaveText("1");
  await expect(tray).toContainText("3");
  await fold(child.id).press("ArrowLeft");
  await expect(fold(child.id)).toBeFocused();
  await expect(row(leaf.id)).toHaveCount(0);
  await expect(lines).toHaveCount(0);
  await expect(page.locator("[data-timeline-dep-hit]")).toHaveCount(0);
  await expect(bars).toHaveCount(2);
  await fold(root.id).click();
  await expect(row(sibling.id)).toHaveCount(0);
  await expect(row(otherChild.id)).toBeVisible();
  // A fold changes the visible rows but not the filtered backlog.
  await expect(tray).toContainText("3");
  await expect(rows).toHaveCount(3);
  await page.reload();
  await expect(fold(root.id)).toHaveAttribute("aria-expanded", "false");
  await fold(root.id).click();
  await expect(fold(child.id)).toHaveAttribute("aria-expanded", "false");
  await fold(child.id).press("ArrowRight");
  await expect(lines).toHaveCount(1);
  await expect(bars).toHaveCount(3);
  await fold(other.id).click();
  await expect(row(otherChild.id)).toHaveCount(0);
  await expect(row(leaf.id)).toBeVisible();
  await expect(lines).toHaveCount(1);
  await page.locator("[data-timeline-tool=filter]").click();
  await page.locator("[data-quick-filter=today]").click();
  await expect(rows).toHaveCount(2);
  await expect(row(child.id)).toHaveCount(1);
  await expect(row(leaf.id)).toHaveCount(1);
  await expect(tray).toHaveCount(0);
  await expect(lines).toHaveCount(0);
  await page.locator("[data-timeline-clear]").click();
  await expect(rows).toHaveCount(5);
  await fold(other.id).click();
  await expect(rows).toHaveCount(6);
  await expect(lines).toHaveCount(1);
  await row(root.id).locator(".prood-timeline-rail-btn").click();
  await page.locator("[data-task-pane-close]").click();
  await expect(row(root.id).locator(".prood-timeline-rail-btn")).toBeFocused();
  await fold(root.id).click();
  await row(root.id).locator(".prood-timeline-rail-btn").click();
  await page.locator("[data-task-pane-subtask]").filter({ hasText: "Outline" }).click();
  await expect(fold(root.id)).toHaveAttribute("aria-expanded", "true");
  await expect(row(child.id).locator(".prood-timeline-rail-btn")).toHaveAttribute("aria-current", "true");
  await expect(lines).toHaveCount(1);
  await assertCleanHealth(page, health);
});

test("Timeline places an unscheduled task on a date from the tray or rail without reparenting", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline tray", "timeline-tray");
  const project = await createProject(server, jar, ws.id, "Plan");
  const section = await api<{ section: { id: string } }>(server.baseURL, "/api/v1/projects/" + project.id + "/sections", {
    method: "POST", jar, json: { name: "Studio" },
  });
  const sectionId = section.data.section.id;
  const parent = await createTask(server, jar, project.id, { title: "Draft", sectionId });
  const child = await createTask(server, jar, project.id, { title: "Review", parentTaskId: parent.id });
  const health = await attachHealthListeners(page);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
  await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=timeline");
  await page.locator("[data-timeline-today]").click();
  const today = (await page.locator("[data-schedule-today]").getAttribute("data-schedule-today"))!;
  const tray = page.locator("[data-timeline-tray]");
  const item = page.locator('[data-timeline-unscheduled="' + child.id + '"]');
  const title = page.locator('[data-timeline-task="' + parent.id + '"]');
  const tip = page.locator(".prood-timeline-drop-tip");
  const writes: string[] = [];
  page.on("request", req => { if (req.method() === "PATCH") writes.push(req.url()); });
  await expect(tray).toHaveAttribute("aria-expanded", "false");
  await tray.click();
  await expect(item).toBeVisible();
  await tray.click();
  await expect(item).toBeHidden();
  await tray.click();
  async function drag(source: Locator, date: string) {
    const from = (await source.boundingBox())!;
    const to = (await page.locator('[data-timeline-day="' + date + '"]').boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height + 18, { steps: 8 });
    await expect(tip).toContainText(date);
    await expect(page.locator(".prood-timeline-drop-day")).toBeVisible();
  }
  await drag(item, today);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(tip).toHaveCount(0);
  await drag(item, today);
  await page.mouse.move(2, 2);
  await page.mouse.up();
  await expect(page.locator("aside[data-task-pane]")).toBeHidden();
  expect(writes).toHaveLength(0);
  for (const [task, source, offset] of [[child, item, 5], [parent, title, 2]] as const) {
    const date = addDaysToIsoDate(today, offset);
    await drag(source, date);
    await expect(page.locator('[data-timeline-range="' + task.id + '"] .prood-timeline-range-preview')).toBeVisible();
    const saved = page.waitForResponse(res => res.request().method() === "PATCH" && res.url().endsWith("/tasks/" + task.id));
    await page.mouse.up();
    const result = await saved;
    expect(result.ok()).toBe(true);
    const data = (await result.json() as TaskResponse).task;
    expect(data).toMatchObject({ id: task.id, parentTaskId: task.parentTaskId, sectionId, startOn: date, dueOn: date });
    await expect(tip).toHaveCount(0);
    await expect(page.locator("aside[data-task-pane]")).toBeHidden();
    await expect(page.locator(".prood-timeline-cell-input")).toHaveCount(0);
    await page.reload();
    const bar = page.locator('[data-timeline-bar="' + task.id + '"]');
    await expect(bar).toHaveAttribute("data-start-on", date);
    await expect(bar).toHaveAttribute("data-due-on", date);
    await bar.press("Enter");
    await expect(page.locator("[data-task-pane-start]")).toHaveValue(date);
    await expect(page.locator("[data-task-pane-due]")).toHaveValue(date);
    await page.locator("[data-task-pane-close]").click();
    if (task === child) await expect(tray).toContainText("1");
  }
  await expect(tray).toHaveCount(0);
  await expect(page.locator("[data-timeline-row]")).toHaveCount(2);
  await expect(page.locator("[data-timeline-fold]")).toHaveText("1");
  expect(writes).toHaveLength(2);
  await assertCleanHealth(page, health);
});

test("Timeline draws inclusive dates on an undated row and persists them in task details", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Schedule planning", "schedule-planning");
  const project = await createProject(server, jar, ws.id, "Release");
  const forward = await createTask(server, jar, project.id, { title: "Design review" });
  const reverse = await createTask(server, jar, project.id, { title: "Publish" });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=timeline`);
  const today = (await page.locator("[data-schedule-today]").getAttribute("data-schedule-today"))!;
  const day = (n: number) => addDaysToIsoDate(today, n);
  const bar = (id: string) => page.locator(`[data-timeline-bar="${id}"]`);
  const row = (id: string) => page.locator(`[data-timeline-range="${id}"]`);
  const tip = page.locator(".prood-timeline-date-preview");
  const writes: string[] = [];
  page.on("request", req => { if (req.method() === "PATCH") writes.push(req.url()); });
  async function center(n: number) {
    return page.locator(`[data-timeline-day="${day(n)}"]`).evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.x + rect.width / 2;
    });
  }
  async function draw(id: string, a: number, b: number) {
    await page.locator("[data-timeline-today]").click();
    // Wait for the restored horizontal scroll before reading screen coordinates.
    const scroller = page.locator("[data-timeline-scroller]");
    await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    const x1 = await center(a);
    const x2 = await center(b);
    const y = await row(id).evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.y + r.height / 2;
    });
    const count = writes.length;
    await page.mouse.move(x1, y);
    await page.mouse.down();
    await page.mouse.move(x2, y, { steps: 8 });
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(day(Math.min(a, b)));
    await expect(tip).toContainText(day(Math.max(a, b)));
    await expect(row(id).locator(".prood-timeline-range-preview")).toBeVisible();
    expect(writes.length).toBe(count);
  }
  // Starting on the existing "Schedule today" shortcut must also support drag and Escape.
  await draw(reverse.id, 0, 4);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(tip).toHaveCount(0);
  await expect(bar(reverse.id)).toHaveCount(0);
  await expect(page.locator(".prood-timeline-cell-input")).toHaveCount(0);
  for (const [task, a, b] of [[forward, 4, 8], [reverse, 0, -1]] as const) {
    await draw(task.id, a, b);
    const saved = page.waitForResponse(res => res.request().method() === "PATCH" && res.url().endsWith(`/tasks/${task.id}`), { timeout: 7000 });
    await page.mouse.up();
    expect((await saved).ok()).toBe(true);
    const first = Math.min(a, b);
    const last = Math.max(a, b);
    const block = bar(task.id);
    await expect(block).toBeVisible();
    await page.reload();
    await expect(block).toHaveAttribute("data-start-on", day(first));
    await expect(block).toHaveAttribute("data-due-on", day(last));
    const bounds = (await block.boundingBox())!;
    expect(bounds.x).toBeCloseTo(await center(first) - 18, 0);
    expect(bounds.width).toBe(36 * (last - first + 1));
    await block.press("Enter");
    await expect(page.locator("[data-task-pane-start]")).toHaveValue(day(first));
    await expect(page.locator("[data-task-pane-due]")).toHaveValue(day(last));
    await page.locator("[data-task-pane-close]").click();
  }
  expect(writes.length).toBe(2);
});

test("Timeline previews bar moves and both resizes, then reloads the saved dates", async ({ page }, testInfo) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline gestures", "timeline-gestures");
  const project = await createProject(server, jar, ws.id, "Schedule");
  const today = formatDateInTimezone(new Date(), "Asia/Tokyo");
  const day = (offset: number) => addDaysToIsoDate(today, offset);
  const task = await createTask(server, jar, project.id, { title: "Release review", startOn: today, dueOn: day(2) });
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=timeline`);
  const bar = page.locator(`[data-timeline-bar="${task.id}"]`);
  const preview = page.locator(".prood-timeline-date-preview");
  let saves = 0;
  page.on("request", (req) => {
    if (req.method() === "PATCH" && req.url().endsWith(`/tasks/${task.id}`)) saves++;
  });
  const assertDates = async (start: number, end: number) => {
    await expect(bar).toHaveAttribute("data-start-on", day(start));
    await expect(bar).toHaveAttribute("data-due-on", day(end));
  };
  await assertDates(0, 2);
  async function drag(mode: "move" | "start" | "end", days: number, start: number, end: number,
                      zoom: "day" | "week", cancel = false) {
    await page.locator("[data-timeline-scale]").selectOption(zoom);
    const grip = mode === "move" ? bar : bar.locator(`[data-timeline-resize="${mode}"]`);
    await grip.scrollIntoViewIfNeeded();
    const box = (await grip.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const before = saves;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + days * (zoom === "week" ? 18 : 36), y, { steps: 8 });
    await expect(preview).toBeVisible();
    await expect(preview).toContainText(day(start));
    await expect(preview).toContainText(day(end));
    await expect(page.locator(".prood-timeline-band")).toHaveAttribute("data-start-on", day(start));
    await expect(page.locator(".prood-timeline-band")).toHaveAttribute("data-due-on", day(end));
    const visible = await preview.evaluate((tip) => {
      const r = tip.getBoundingClientRect();
      const clip = tip.closest(".prood-timeline-scroller")!.getBoundingClientRect();
      return r.left >= clip.left && r.right <= clip.right && r.top >= clip.top && r.bottom <= clip.bottom;
    });
    expect(visible).toBe(true);
    expect(saves).toBe(before);
    if (cancel) {
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(preview).toHaveCount(0);
      expect(saves).toBe(before);
      return;
    }
    await testInfo.attach(`${mode}-preview`, { body: await page.locator(".prood-timeline-split").screenshot(), contentType: "image/png" });
    const saved = page.waitForResponse((res) =>
      res.request().method() === "PATCH" && res.url().endsWith(`/tasks/${task.id}`));
    await page.mouse.up();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect((await response.json()).task).toMatchObject({ startOn: day(start), dueOn: day(end) });
    await expect(preview).toHaveCount(0);
    await page.reload();
    await assertDates(start, end);
    expect(saves).toBe(before + 1);
  }

  await drag("move", 2, 2, 4, "day", true);
  await assertDates(0, 2);
  await drag("move", 1, 1, 3, "day");
  await drag("start", -1, 0, 3, "week");
  await drag("end", 2, 0, 5, "day");
  // Shrink through the opposite edge and move the resulting single-day bar.
  await drag("start", 7, 5, 5, "week");
  await drag("move", -1, 4, 4, "week");
});

test("Timeline shows the insertion line and persists vertical drops in List and Timeline", async ({ page }, testInfo) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Row gestures", "row-gestures");
  const project = await createProject(server, jar, ws.id, "Release");
  async function section(name: string) {
    const res = await api<{section: {id: string}}>(server!.baseURL, `/api/v1/projects/${project.id}/sections`,
      { method: "POST", jar, json: { name } });
    expect(res.status).toBe(201);
    return res.data.section.id;
  }
  const plan = await section("Plan");
  const build = await section("Build");
  const shipped = await section("Shipped");
  const startOn = formatDateInTimezone(new Date(), "Asia/Tokyo");
  const dueOn = addDaysToIsoDate(startOn, 2);
  const seed = (title: string, sectionId: string) =>
    createTask(server!, jar, project.id, { title, sectionId, startOn, dueOn });
  const design = await seed("Design", plan);
  const review = await seed("Review", plan);
  const draft = await seed("Draft", plan);
  await createTask(server, jar, project.id, { title: "Review notes", parentTaskId: review.id });
  await seed("Implement", build);
  const ship = await seed("Ship", build);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  const url = `${server.baseURL}/?workspace=${ws.id}&project=${project.id}`;
  await page.goto(url + "&view=timeline");
  const source = page.locator(`[data-timeline-bar="${review.id}"]`);
  const line = page.locator(".prood-timeline-insertion");
  const lane = (id: string) => page.locator(`[data-timeline-lane="${id}"]`);
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PATCH" && r.url().endsWith(`/tasks/${review.id}`)) writes.push(r.url());
  });
  // Switching back from List can replace a visible bar before Playwright reads its bounds.
  async function visibleBox(locator: Locator) {
    let box: Awaited<ReturnType<Locator["boundingBox"]>>;
    await expect.poll(async () => {
      box = await locator.boundingBox();
      return box;
    }, { message: `Waiting for bounds of ${locator}` }).not.toBeNull();
    return box!;
  }
  async function drag(target: Locator, after: boolean, label: string, cancel = false) {
    await expect(source).toBeInViewport();
    const [from, to] = await Promise.all([visibleBox(source), visibleBox(target)]);
    const x = from.x + from.width / 2;
    await page.mouse.move(x, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(x + 3, to.y + (after ? to.height - 5 : 5), { steps: 10 });
    await expect(line).toBeVisible();
    await expect(line).toHaveText(label);
    const hint = await visibleBox(line);
    expect(Math.abs(hint.y + hint.height - (after ? to.y + to.height : to.y))).toBeLessThan(3);
    if (cancel) {
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(line).toHaveCount(0);
      return;
    }
    if (label === "Build") await testInfo.attach("section-drop", {
      body: await page.locator(".prood-timeline-split").screenshot(), contentType: "image/png",
    });
    const saved = page.waitForResponse((r) => r.url().endsWith(`/tasks/${review.id}/reorder`));
    await page.mouse.up();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON().expectedUpdatedAt).toBeTruthy();
    expect((await response.json()).task).toMatchObject({ startOn, dueOn });
  }
  async function verify(groups: [string, string[]][], sectionId: string) {
    await page.reload();
    for (const [id, names] of groups) {
      await expect(page.locator(`[data-timeline-row][data-section-id="${id}"] [data-timeline-task]`)).toHaveText(names);
    }
    await expect(source).toHaveAttribute("data-start-on", startOn);
    await expect(source).toHaveAttribute("data-due-on", dueOn);
    await page.locator('[data-nav-view="list"]').click();
    await page.reload();
    for (const [id, names] of groups) {
      await expect(page.locator(`[data-list-group="${id}"] [data-inline-edit-title]`)).toHaveText(names);
    }
    const stored = await page.request.get(`${server!.baseURL}/api/v1/tasks/${review.id}`);
    expect((await stored.json()).task).toMatchObject({ sectionId, startOn, dueOn });
    await page.locator('[data-nav-view="timeline"]').click();
  }
  await drag(lane(draft.id), true, "Plan", true);
  await drag(lane(draft.id), true, "Plan");
  await verify([[plan, ["Design", "Draft", "Review", "Review notes"]]], plan);
  await drag(lane(design.id), false, "Plan");
  await verify([[plan, ["Review", "Review notes", "Design", "Draft"]]], plan);
  await drag(lane(ship.id), false, "Build");
  await verify([[plan, ["Design", "Draft"]], [build, ["Implement", "Review", "Review notes", "Ship"]]], build);
  const emptyHeader = page.locator(`[data-timeline-section="${shipped}"]`);
  await emptyHeader.click();
  await drag(emptyHeader, true, "Shipped");
  await verify([[build, ["Implement", "Ship"]], [shipped, ["Review", "Review notes"]]], shipped);
  expect(writes).toEqual([]);
});

test("Timeline connector drags persist the same predecessors and successors in task details", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Dependencies", "dependencies");
  const project = await createProject(server, jar, ws.id, "Release plan");
  const today = formatDateInTimezone(new Date(), "Asia/Tokyo");
  const seed = (title: string, day: number) => createTask(server!, jar, project.id, {
    title, startOn: addDaysToIsoDate(today, day), dueOn: addDaysToIsoDate(today, day + 1),
  });
  const design = await seed("Design", 0);
  const review = await seed("Review", 3);
  const ship = await seed("Ship", 6);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=timeline`);
  const bar = (id: string) => page.locator(`[data-timeline-bar="${id}"]`);
  const line = page.locator(".prood-timeline-link-preview");
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/dependencies")) writes.push(req.url());
  });
  async function connect(from: typeof review, edge: "start" | "end", to: typeof review, action: "save" | "cancel" | "duplicate" | "cycle" | "self") {
    const before = writes.length;
    await bar(from.id).hover();
    const port = page.locator(`[data-timeline-lane="${from.id}"] [data-timeline-connector="${edge}"]`);
    await expect(port).toHaveCSS("opacity", "1");
    const origin = (await port.boundingBox())!;
    const dest = (await bar(to.id).boundingBox())!;
    await page.mouse.move(origin.x + origin.width / 2, origin.y + origin.height / 2);
    await page.mouse.down();
    await page.mouse.move(dest.x + dest.width / 2, dest.y + dest.height / 2, { steps: 8 });
    await expect(line).toBeVisible();
    if (action === "self") {
      await expect(page.locator("[data-link-target]")).toHaveCount(0);
    } else {
      const valid = action === "save" || action === "cancel";
      await expect(bar(to.id)).toHaveAttribute("data-link-target", valid ? "valid" : "invalid");
      const label = page.locator(".prood-timeline-link-label");
      await expect(label).toBeVisible();
      await expect(label).toHaveText(valid ? `${edge === "end" ? "Successor" : "Predecessor"}: ${to.title}`
        : action === "duplicate" ? /already exists/ : /cycle/);
    }
    expect(writes.length).toBe(before);
    if (action === "save") {
      const pending = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/dependencies"), { timeout: 7000 });
      await page.mouse.up();
      const result = await pending;
      expect(result.ok()).toBe(true);
      const blocker = edge === "end" ? from : to;
      const blocked = edge === "end" ? to : from;
      const dep = (await result.json()).dependency;
      expect(dep).toMatchObject({ blockerTaskId: blocker.id, blockedTaskId: blocked.id });
      await expect(page.locator(`[data-timeline-dep="${dep.id}"]`)).toBeVisible();
    } else {
      if (action === "cancel") await page.keyboard.press("Escape");
      await page.mouse.up();
      expect(writes.length).toBe(before);
    }
    await expect(line).toHaveCount(0);
    await expect(page.locator("[data-link-target]")).toHaveCount(0);
  }
  await connect(review, "end", review, "self");
  await connect(review, "end", ship, "cancel");
  await connect(review, "end", ship, "save");
  await connect(review, "start", design, "save");
  await connect(review, "end", ship, "duplicate");
  await connect(ship, "end", design, "cycle");
  await page.reload();
  await expect(page.locator("[data-timeline-dep]")).toHaveCount(2);
  async function assertArrow(from: typeof review, to: typeof review) {
    const path = page.locator(`[data-blocker-task-id="${from.id}"][data-blocked-task-id="${to.id}"]`);
    await expect(path).toHaveAttribute("marker-end", /url/);
    // Read the SVG and both bars in one frame. The viewport can scroll during reload.
    const { points, a, b } = await path.evaluate((node, ids) => {
      const p = node as SVGPathElement;
      const matrix = p.getScreenCTM()!;
      const points = [0, p.getTotalLength()].map((d) => {
        const point = p.getPointAtLength(d).matrixTransform(matrix);
        return { x: point.x, y: point.y };
      });
      const bounds = (id: string) => {
        const rect = document.querySelector(`[data-timeline-bar="${id}"]`)!.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      };
      return { points, a: bounds(ids.from), b: bounds(ids.to) };
    }, { from: from.id, to: to.id });
    expect(points[0]!.x).toBeCloseTo(a.x + a.width, 0);
    expect(points[1]!.x).toBeCloseTo(b.x, 0);
    expect(points[0]!.y).toBeCloseTo(a.y + a.height / 2, 0);
    expect(points[1]!.y).toBeCloseTo(b.y + b.height / 2, 0);
  }
  await assertArrow(design, review);
  await assertArrow(review, ship);
  for (const [task, predecessors, successors] of [
    [design, [], ["Review"]], [review, ["Design"], ["Ship"]], [ship, ["Review"], []],
  ] as const) {
    await bar(task.id).press("Enter");
    const deps = page.locator("[data-task-pane-deps]");
    await expect(deps.locator("[data-task-pane-dep-id]")).toHaveCount(predecessors.length + successors.length);
    for (const [label, titles] of [["Blocked by", predecessors], ["Blocks", successors]] as const) {
      const items = deps.locator("p").filter({ hasText: new RegExp(`^${label}$`) }).locator("+ ul .prood-link-btn");
      await expect(items).toHaveText([...titles]);
    }
    await page.locator("[data-task-pane-close]").click();
  }
  expect(writes.length).toBe(2);
});

test("Timeline unlinks just the selected line and persists both task detail lists", async ({ page }, testInfo) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Schedule", "schedule");
  const project = await createProject(server, jar, ws.id, "Release");
  const today = formatDateInTimezone(new Date(), "Asia/Tokyo");
  const seed = (title: string, day: number) => createTask(server!, jar, project.id, {
    title, startOn: addDaysToIsoDate(today, day), dueOn: addDaysToIsoDate(today, day + 1),
  });
  const brief = await seed("Brief", 0);
  const design = await seed("Design", 3);
  const review = await seed("Review", 6);
  const ship = await seed("Ship", 9);
  async function link(from: typeof brief, to: typeof brief) {
    const result = await api<TaskDependencyResponse>(server!.baseURL, `/api/v1/tasks/${from.id}/dependencies`, {
      method: "POST", jar, json: { type: "blocks", targetTaskId: to.id },
    });
    expect(result.status).toBe(201);
    return result.data.dependency.id;
  }
  const incoming = await link(brief, design);
  const selected = await link(design, review);
  const outgoing = await link(review, ship);
  await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=timeline`);
  const hit = page.locator(`[data-timeline-dep-hit="${selected}"]`);
  const button = page.locator("button[data-timeline-unlink]");
  const bar = (id: string) => page.locator(`[data-timeline-bar="${id}"]`);
  const lines = page.locator("[data-timeline-dep]");
  await expect(lines).toHaveCount(3);
  await hit.focus();
  await hit.press("Enter");
  await expect(button).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button).toBeHidden();
  await expect(bar(design.id)).toBeFocused();
  async function hoverLine() {
    const point = await hit.evaluate((el) => {
      const path = el as SVGPathElement;
      const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
      return { x: p.x, y: p.y };
    });
    await page.mouse.move(point.x, point.y);
    await expect(button).toBeVisible();
  }
  await hoverLine();
  await expect(page.locator("[data-timeline-dep].is-selected")).toHaveAttribute("data-timeline-dep", selected);
  await expect(page.locator("[data-timeline-bar].is-dep-endpoint")).toHaveCount(2);
  await expect(bar(design.id)).toHaveClass(/is-dep-endpoint/);
  await expect(bar(review.id)).toHaveClass(/is-dep-endpoint/);
  await expect(button).toHaveAccessibleName(/Design → .*Review.*Remove dependency/);
  await button.hover();
  await testInfo.attach("selected-dependency", { body: await page.screenshot(), contentType: "image/png" });
  const endpoint = `/api/v1/tasks/${design.id}/dependencies/${selected}`;
  await page.route(`**${endpoint}`, route => route.fulfill({ status: 409, json: { error: { code: "CONFLICT", messageKey: "error.conflict" } } }), { times: 1 });
  await button.click();
  await expect(page.locator(".prood-schedule-notice")).toBeVisible();
  await expect(lines).toHaveCount(3);
  const deleted = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().endsWith(endpoint));
  await button.click();
  expect((await deleted).ok()).toBe(true);
  await expect(lines).toHaveCount(2);
  await page.reload();
  await expect(lines).toHaveCount(2);
  await expect(page.locator(`[data-timeline-dep="${selected}"]`)).toHaveCount(0);
  await expect(page.locator(`[data-timeline-dep="${incoming}"]`)).toBeVisible();
  await expect(page.locator(`[data-timeline-dep="${outgoing}"]`)).toBeVisible();
  for (const [task, predecessors, successors] of [[design, ["Brief"], []], [review, [], ["Ship"]]] as const) {
    await bar(task.id).press("Enter");
    const deps = page.locator("[data-task-pane-deps]");
    await expect(deps.locator("[data-task-pane-dep-id]")).toHaveCount(1);
    for (const [label, titles] of [["Blocked by", predecessors], ["Blocks", successors]] as const) {
      await expect(deps.getByText(label, { exact: true }).locator("+ ul .prood-link-btn")).toHaveText([...titles]);
    }
    await page.locator("[data-task-pane-close]").click();
  }
});

test("Timeline & Calendar: lazy load, critical path, SVG deps, drag & IME-safe keyboard SSE sync, TaskPane deps, 15a filter parity, IANA timezone boundaries, and Viewer read-only", async ({
  browser,
}) => {
  server = await startE2EServer();
  const adminJar = await bootstrapAdmin(server);

  // Create a workspace with explicit IANA timezone (Pacific/Honolulu) so today boundary is non-UTC
  const tz = "Pacific/Honolulu";
  const expectedToday = formatDateInTimezone(new Date(), tz);
  const wsRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Schedule E2E WS", timezone: tz },
    },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;

  // Also create a second workspace in Asia/Tokyo to verify IANA timezone switch changes today boundary
  const tzTokyo = "Asia/Tokyo";
  const expectedTokyoToday = formatDateInTimezone(new Date(), tzTokyo);
  const wsTokyoRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Tokyo E2E WS", timezone: tzTokyo },
    },
  );
  expect(wsTokyoRes.status).toBe(201);
  const tokyoProjRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${wsTokyoRes.data.workspace.id}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Tokyo Roadmap", visibility: "workspace", kind: "general" },
    },
  );
  expect(tokyoProjRes.status).toBe(201);

  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");

  const projRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Release Timeline", visibility: "workspace", kind: "general" },
    },
  );
  expect(projRes.status).toBe(201);
  const projectId = projRes.data.project.id;

  // Create tasks relative to workspace today:
  // Critical chain: A (5d) -> B (6d) -> C (5d) = 16d
  // Parallel branch: D (2d)
  // Unscheduled task: U
  const d0 = expectedToday;
  const dAEnd = addDaysToIsoDate(d0, 4);
  const dBStart = addDaysToIsoDate(d0, 5);
  const dBEnd = addDaysToIsoDate(d0, 10);
  const dCStart = addDaysToIsoDate(d0, 11);
  const dCEnd = addDaysToIsoDate(d0, 15);
  const dDEnd = addDaysToIsoDate(d0, 1);

  const createTask = async (body: Record<string, unknown>) => {
    const res = await api<TaskResponse>(
      server!.baseURL,
      `/api/v1/projects/${projectId}/tasks`,
      { method: "POST", jar: adminJar, json: body },
    );
    expect(res.status).toBe(201);
    return res.data.task;
  };

  const taskA = await createTask({ title: "Milestone A", startOn: d0, dueOn: dAEnd });
  const taskB = await createTask({ title: "Milestone B", startOn: dBStart, dueOn: dBEnd });
  const taskC = await createTask({ title: "Milestone C", startOn: dCStart, dueOn: dCEnd });
  const taskD = await createTask({ title: "Side Task D", startOn: d0, dueOn: dDEnd });
  const taskU = await createTask({ title: "Unscheduled U" });

  // Dependencies: A -> B, B -> C
  const depAB = await api<TaskDependencyResponse>(
    server.baseURL,
    `/api/v1/tasks/${taskA.id}/dependencies`,
    { method: "POST", jar: adminJar, json: { targetTaskId: taskB.id, type: "blocks" } },
  );
  expect(depAB.status).toBe(201);

  const depBC = await api<TaskDependencyResponse>(
    server.baseURL,
    `/api/v1/tasks/${taskB.id}/dependencies`,
    { method: "POST", jar: adminJar, json: { targetTaskId: taskC.id, type: "blocks" } },
  );
  expect(depBC.status).toBe(201);

  // Open Tab 1 (admin) and Tab 2 (admin, SSE mirror) and Tab 3 (viewer)
  const adminCtx1 = await browser.newContext();
  const adminCtx2 = await browser.newContext();
  const viewerCtx = await browser.newContext();
  const page1 = await adminCtx1.newPage();
  const page2 = await adminCtx2.newPage();
  const viewerPage = await viewerCtx.newPage();

  const health1 = await attachHealthListeners(page1);
  const health2 = await attachHealthListeners(page2);
  const healthViewer = await attachHealthListeners(viewerPage);

  try {
    // Track network script requests on page1 to verify lazy loading
    const loadedScriptUrls: string[] = [];
    page1.on("response", (res) => {
      if (res.url().endsWith(".js")) {
        loadedScriptUrls.push(res.url());
      }
    });

    await signIn(page1, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health1);
    await signIn(page2, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health2);
    await signIn(viewerPage, server.baseURL, VIEWER_EMAIL, USER_PASSWORD, healthViewer);

    // Select "Schedule E2E WS" explicitly if Tokyo WS was selected or vice versa
    const wsSelect1 = page1.locator("select").first();
    await wsSelect1.selectOption(workspaceId);
    const wsSelect2 = page2.locator("select").first();
    await wsSelect2.selectOption(workspaceId);

    // Ensure lazy timeline bundle is NOT eagerly loaded on List view
    expect(loadedScriptUrls.some((u) => u.includes("timeline"))).toBe(false);

    // Switch both admin tabs to Timeline view
    await page1.locator("[data-nav-view='timeline']").click();
    await page2.locator("[data-nav-view='timeline']").click();

    await expect(page1.locator("[data-schedule-view='timeline']")).toBeVisible();
    await expect(page2.locator("[data-schedule-view='timeline']")).toBeVisible();

    // Verify workspace IANA timezone badge & today line match Pacific/Honolulu
    await expect(page1.locator("[data-schedule-timezone]")).toHaveAttribute(
      "data-schedule-timezone",
      tz,
    );
    await expect(page1.locator("[data-schedule-today]")).toHaveAttribute(
      "data-schedule-today",
      expectedToday,
    );
    await expect(page1.locator("[data-timeline-today-line]")).toHaveAttribute(
      "data-timeline-today-line",
      expectedToday,
    );

    // Verify critical path highlighting: A, B, C critical; D non-critical
    await expect(page1.locator(`[data-timeline-bar='${taskA.id}']`)).toHaveAttribute(
      "data-critical",
      "true",
    );
    await expect(page1.locator(`[data-timeline-bar='${taskB.id}']`)).toHaveAttribute(
      "data-critical",
      "true",
    );
    await expect(page1.locator(`[data-timeline-bar='${taskC.id}']`)).toHaveAttribute(
      "data-critical",
      "true",
    );
    await expect(page1.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-critical",
      "false",
    );

    // Verify 2 SVG dependency connectors rendered
    await expect(page1.locator("[data-timeline-dep]")).toHaveCount(2);

    // Verify zoom levels (week -> month -> day) and pan controls
    for (const level of ["week", "month", "day"]) {
      await page1.locator("[data-timeline-scale]").selectOption(level);
      await expect(page1.locator("[data-timeline-scale]")).toHaveValue(level);
    }
    await page1.locator("[data-timeline-pan='next']").click();
    await page1.locator("[data-timeline-pan='prev']").click();
    await page1.locator("[data-timeline-today='true']").click();

    // IME-safety test: synthetic composing keydown (isComposing=true / keyCode=229) must NOT reschedule
    const barD1 = page1.locator(`[data-timeline-bar='${taskD.id}']`);
    await barD1.focus();
    await barD1.evaluate((el) => {
      const ev = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      Object.defineProperty(ev, "keyCode", { value: 229 });
      el.dispatchEvent(ev);
    });
    await expect(barD1).toHaveAttribute("data-start-on", d0);
    await expect(barD1).toHaveAttribute("data-due-on", dDEnd);

    // Non-IME keyboard ArrowRight shifts taskD by +1 day and syncs via SSE to Tab 2
    const dDStart1 = addDaysToIsoDate(d0, 1);
    const dDEnd1 = addDaysToIsoDate(dDEnd, 1);
    await barD1.press("ArrowRight");
    await expect(page1.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-start-on",
      dDStart1,
    );
    await expect(page1.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-due-on",
      dDEnd1,
    );
    // Tab 2 receives live SSE update without manual reload
    await expect(page2.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-start-on",
      dDStart1,
      { timeout: 10_000 },
    );
    await expect(page2.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-due-on",
      dDEnd1,
      { timeout: 10_000 },
    );

    // Shift+ArrowRight extends dueOn by +1 day WITHOUT manually refocusing,
    // verifying keyboard focus survives SSE-triggered dependency refreshes.
    const dDEnd2 = addDaysToIsoDate(dDEnd1, 1);
    await page1.keyboard.press("Shift+ArrowRight");
    await expect(page1.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-due-on",
      dDEnd2,
    );
    await expect(page2.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-due-on",
      dDEnd2,
      { timeout: 10_000 },
    );

    // Pointer drag-to-move barD by +36px (+1 day in day zoom)
    const barDLocator = page1.locator(`[data-timeline-bar='${taskD.id}']`);
    let barBox: { x: number; y: number; width: number; height: number } | null = null;
    await expect
      .poll(async () => {
        barBox = await barDLocator.boundingBox();
        return barBox !== null;
      })
      .toBe(true);
    expect(barBox).toBeTruthy();
    const startX = barBox!.x + barBox!.width / 2;
    const startY = barBox!.y + barBox!.height / 2;
    await page1.mouse.move(startX, startY);
    await page1.mouse.down();
    await page1.mouse.move(startX + 36, startY, { steps: 6 });
    await page1.mouse.up();
    const dDStart2 = addDaysToIsoDate(dDStart1, 1);
    const dDEnd3 = addDaysToIsoDate(dDEnd2, 1);
    await expect(page1.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-start-on",
      dDStart2,
    );
    await expect(page2.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveAttribute(
      "data-due-on",
      dDEnd3,
      { timeout: 10_000 },
    );

    // Open TaskPane by clicking the row title for taskD (or pressing Enter on the bar)
    await page1.locator(`[data-timeline-bar='${taskD.id}']`).focus();
    await page1.locator(`[data-timeline-bar='${taskD.id}']`).press("Enter");
    await expect(page1.locator("[data-task-pane]")).toBeVisible();
    await expect(page1.locator("[data-task-pane-start]")).toHaveValue(dDStart2);
    await expect(page1.locator("[data-task-pane-due]")).toHaveValue(dDEnd3);

    // TaskPane inverted date range rejected cleanly
    await page1.locator("[data-task-pane-start]").fill(addDaysToIsoDate(dDEnd3, 3));
    await page1.locator("[data-task-pane-save]").click();
    await expect(
      page1.locator("[data-task-pane-banners] [role='alert']"),
    ).toContainText("Start date cannot be later than due date");
    // Restore valid start date
    await page1.locator("[data-task-pane-start]").fill(dDStart2);

    // TaskPane add dependency: taskD blocked_by taskA -> SVG edges increase 2 -> 3
    await page1.locator("[data-task-pane-deps] summary").click();
    await page1.locator("[data-task-pane-dep-type]").selectOption("blocked_by");
    await page1.locator("[data-task-pane-dep-target]").selectOption(taskA.id);
    await page1.locator("[data-task-pane-dep-add]").click();
    await expect(page1.locator("[data-task-pane-dep-id]")).toHaveCount(1);
    await expect(page1.locator("[data-timeline-dep]")).toHaveCount(3);
    // SSE updates Tab 2 SVG dependency connectors to 3 as well
    await expect(page2.locator("[data-timeline-dep]")).toHaveCount(3, { timeout: 10_000 });

    // Remove the newly added dependency from TaskPane -> back to 2 SVG edges
    await page1.locator("[data-task-pane-dep-remove]").first().click();
    await expect(page1.locator("[data-task-pane-dep-id]")).toHaveCount(0);
    await expect(page1.locator("[data-timeline-dep]")).toHaveCount(2);
    await expect(page2.locator("[data-timeline-dep]")).toHaveCount(2, { timeout: 10_000 });

    // Close TaskPane
    await page1.locator("[data-task-pane-close]").click();

    // Quick-schedule unscheduled task U directly from Timeline
    await page1.locator(`[data-timeline-schedule='${taskU.id}']`).click();
    await expect(page1.locator(`[data-timeline-bar='${taskU.id}']`)).toBeVisible();

    // Switch to Calendar view and verify workspace IANA timezone today cell & tasks
    await page1.locator("[data-nav-view='calendar']").click();
    await expect(page1.locator("[data-schedule-view='calendar']")).toBeVisible();
    await expect(page1.locator("[data-schedule-timezone]")).toHaveAttribute(
      "data-schedule-timezone",
      tz,
    );
    await expect(page1.locator("[data-is-today='true']")).toHaveAttribute(
      "data-calendar-day",
      expectedToday,
    );
    const multiBars = page1.locator(`.prood-calendar-span-bar[data-calendar-task='${taskA.id}']`);
    const barCount = await multiBars.count();
    expect(barCount).toBeGreaterThanOrEqual(1);
    expect(barCount).toBeLessThanOrEqual(2);
    await expect(
      page1.locator(`.prood-calendar-span-bar[data-calendar-task='${taskA.id}'][data-calendar-span-start='${d0}']`),
    ).toHaveCount(1);

    // Multi-day Calendar span bar drag: dragging start of Milestone A (left edge = d0) onto Day 2 shifts by +1 day
    const dAShiftedStart = addDaysToIsoDate(d0, 1);
    await page1
      .locator(`.prood-calendar-span-bar[data-calendar-task='${taskA.id}'][data-calendar-span-start='${d0}']`)
      .dragTo(page1.locator(`[data-calendar-day='${dAShiftedStart}']`), {
        sourcePosition: { x: 10, y: 10 },
      });
    await expect(
      page1.locator(`.prood-calendar-span-bar[data-calendar-task='${taskA.id}'][data-calendar-span-start='${d0}']`),
    ).toHaveCount(0);
    await expect(
      page1.locator(
        `.prood-calendar-span-bar[data-calendar-task='${taskA.id}'][data-calendar-span-start='${dAShiftedStart}']`,
      ),
    ).toHaveCount(1);
    // Shift Milestone A back by -1 day via keyboard arrow on the focused span bar
    await page1
      .locator(
        `.prood-calendar-span-bar[data-calendar-task='${taskA.id}'][data-calendar-span-start='${dAShiftedStart}']`,
      )
      .focus();
    await page1.keyboard.press("ArrowLeft");
    await expect(
      page1.locator(`.prood-calendar-span-bar[data-calendar-task='${taskA.id}'][data-calendar-span-start='${d0}']`),
    ).toHaveCount(1);

    // Verify 15a filter bar parity: mark taskD completed via its project's done status, then filter completion=open
    const doneStatus = projRes.data.project.statuses.find((s) => s.category === "done");
    expect(doneStatus).toBeTruthy();

    const latestD = await api<TaskResponse>(
      server.baseURL,
      `/api/v1/tasks/${taskD.id}`,
      { method: "GET", jar: adminJar },
    );
    expect(latestD.status).toBe(200);

    const completeD = await api<TaskResponse>(
      server.baseURL,
      `/api/v1/tasks/${taskD.id}`,
      {
        method: "PATCH",
        jar: adminJar,
        json: {
          statusId: doneStatus!.id,
          expectedVersion: latestD.data.task.version,
        },
      },
    );
    expect(completeD.status).toBe(200);

    await page1.locator("[data-calendar-tool='filter']").click();
    await page1.locator("[data-quick-filter='incomplete']").click();
    await expect(page1.locator(`[data-calendar-task='${taskD.id}']`)).toHaveCount(0);
    await expect(page1.locator(`[data-calendar-task='${taskA.id}']`).first()).toBeVisible();

    await page1.locator("[data-nav-view='timeline']").click();
    await expect(page1.locator(`[data-timeline-bar='${taskD.id}']`)).toHaveCount(0);
    await expect(page1.locator(`[data-timeline-bar='${taskA.id}']`)).toBeVisible();

    // Verify switching workspace to Tokyo updates timezone & today boundary on Timeline
    await wsSelect1.selectOption(wsTokyoRes.data.workspace.id);
    await expect(page1.locator("[data-schedule-timezone]")).toHaveAttribute(
      "data-schedule-timezone",
      tzTokyo,
    );
    await expect(page1.locator("[data-schedule-today]")).toHaveAttribute(
      "data-schedule-today",
      expectedTokyoToday,
    );

    // Viewer read-only verification on Timeline & Calendar
    await viewerPage.locator("[data-nav-view='timeline']").click();
    await expect(viewerPage.locator("[data-schedule-view='timeline']")).toBeVisible();
    await expect(viewerPage.locator("[data-timeline-dep]")).toHaveCount(2);
    // A viewer can inspect dependencies but cannot drag a connection or resize a bar.
    await expect(viewerPage.locator(".prood-timeline-empty-cell")).toHaveCount(0);
    await expect(viewerPage.locator("[data-timeline-range]")).toHaveCount(0);
    await expect(viewerPage.locator(".prood-timeline-rail .can-place, .prood-timeline-tray .can-place")).toHaveCount(0);
    await expect(viewerPage.locator("[data-timeline-connector]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-timeline-resize]")).toHaveCount(0);
    const viewerBarA = viewerPage.locator(`[data-timeline-bar='${taskA.id}']`);
    await expect(viewerPage.locator("[data-timeline-complete], [data-timeline-section-more]")).toHaveCount(0);
    await viewerBarA.press("Shift+F10");
    await expect(viewerPage.locator("[data-timeline-action]")).toHaveCount(2);
    await expect(viewerPage.locator('[data-timeline-action="complete"]')).toHaveCount(0);
    await viewerPage.keyboard.press("Escape");
    await viewerBarA.focus();
    await expect(viewerPage.locator("[data-timeline-dep-hit], [data-timeline-unlink]")).toHaveCount(0);
    await viewerBarA.press("ArrowRight");
    // Unchanged because viewer is read-only
    await expect(viewerBarA).toHaveAttribute("data-start-on", d0);
    // Open TaskPane as viewer: no add/remove dependency buttons
    await viewerBarA.press("Enter");
    await expect(viewerPage.locator("[data-task-pane]")).toBeVisible();
    await expect(viewerPage.locator("[data-task-pane-dep-add]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-task-pane-dep-remove]")).toHaveCount(0);

    await assertCleanHealth(page1, health1);
    await assertCleanHealth(page2, health2);
    await assertCleanHealth(viewerPage, healthViewer);
  } finally {
    await adminCtx1.close();
    await adminCtx2.close();
    await viewerCtx.close();
  }
});

test("Timeline performance benchmark on fixed 250-task + 80-dependency dataset", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  server = await startE2EServer();
  const adminJar = await bootstrapAdmin(server);

  const wsRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    { method: "POST", jar: adminJar, json: { name: "Bench WS", timezone: "UTC" } },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;

  const projRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Bench 250 Project", visibility: "workspace", kind: "general" },
    },
  );
  expect(projRes.status).toBe(201);
  const projectId = projRes.data.project.id;

  // Seed 250 scheduled tasks and 80 dependencies directly in DB for deterministic benchmark dataset
  const idGen = createSystemIdGenerator();
  const baseDate = formatDateInTimezone(new Date(), "UTC");
  const nowIso = new Date().toISOString();
  const taskIds: ReturnType<typeof idGen.next<"tsk">>[] = [];

  await server.db.uow.run(async (repos) => {
    for (let i = 0; i < 250; i += 1) {
      const id = idGen.next("tsk");
      taskIds.push(id);
      const offset = (i % 40) - 5;
      const startOn = addDaysToIsoDate(baseDate, offset);
      const dueOn = addDaysToIsoDate(startOn, (i % 5) + 1);
      await repos.tasks.create({
        id,
        workspaceId,
        projectId,
        parentTaskId: null,
        statusId: null,
        title: `Bench Task #${String(i + 1).padStart(3, "0")}`,
        description: "",
        assigneeId: null,
        createdBy: null,
        startOn,
        dueOn,
        position: i,
        sortOrder: `a${String(i).padStart(4, "0")}`,
        createdAt: nowIso,
      });
    }
    for (let i = 0; i < 80; i += 1) {
      await repos.taskDependencies.create({
        id: idGen.next("dep"),
        workspaceId,
        blockerTaskId: taskIds[i]!,
        blockedTaskId: taskIds[i + 1]!,
        createdBy: null,
        createdAt: nowIso,
      });
    }
  });

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const health = await attachHealthListeners(page);

  try {
    await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);

    for (const layout of ["list", "compact"]) {
      // Cold navigation for list, then a warm layout switch for compact.
      const t0 = performance.now();
      if (layout === "list") await page.locator("[data-nav-view='timeline']").click();
      else await page.locator("[data-timeline-layout]").selectOption(layout);
      await expect(page.locator("[data-timeline-layout]")).toHaveValue(layout);
      await expect(page.locator("[data-timeline-bar]")).toHaveCount(250, {
        timeout: 20_000,
      });
      await expect(page.locator("[data-timeline-dep]")).toHaveCount(80);
      const initialRenderMs = performance.now() - t0;
      const mounted = await page.evaluateHandle(() =>
        Array.from(document.querySelectorAll("[data-timeline-bar], [data-timeline-dep]")),
      );
      const dom = await page.locator("[data-schedule-view='timeline'] *").count();

      // Measure horizontal pan (6 actions: 3 next + 3 prev)
      const panDurations: number[] = [];
      for (const dir of ["next", "next", "next", "prev", "prev", "prev"] as const) {
        const p0 = performance.now();
        await page.locator(`[data-timeline-pan='${dir}']`).click();
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
        panDurations.push(performance.now() - p0);
      }

      // Measure zoom switches (week -> month -> day -> week -> day)
      const zoomDurations: number[] = [];
      for (const z of ["week", "month", "day", "week", "day"] as const) {
        const z0 = performance.now();
        await page.locator("[data-timeline-scale]").selectOption(z);
        await expect(page.locator("[data-timeline-scale]")).toHaveValue(z);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
        zoomDurations.push(performance.now() - z0);
      }

      const median = (arr: number[]) => {
        const sorted = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 === 0
          ? (sorted[mid - 1]! + sorted[mid]!) / 2
          : sorted[mid]!;
      };

      const metrics = {
        driver: server.driver,
        layout,
        tasks: 250,
        dependencies: 80,
        initialRenderMs: Number(initialRenderMs.toFixed(2)),
        dom,
        retained: await mounted.evaluate((nodes) => nodes.filter((node) => node.isConnected).length),
        panP50Ms: Number(median(panDurations).toFixed(2)),
        panMaxMs: Number(Math.max(...panDurations).toFixed(2)),
        zoomP50Ms: Number(median(zoomDurations).toFixed(2)),
        zoomMaxMs: Number(Math.max(...zoomDurations).toFixed(2)),
      };
      await mounted.dispose();
      expect(metrics.retained).toBe(metrics.tasks + metrics.dependencies);
      console.log(`[PR19_TIMELINE_BENCH] ${JSON.stringify(metrics)}`);

      // Generous regression ceilings to catch catastrophic O(n^2) regressions without CI flakiness
      expect(metrics.initialRenderMs).toBeLessThan(10_000);
      expect(metrics.panMaxMs).toBeLessThan(2_000);
      expect(metrics.zoomMaxMs).toBeLessThan(2_000);
    }

    await assertCleanHealth(page, health);
  } finally {
    await ctx.close();
  }
});
