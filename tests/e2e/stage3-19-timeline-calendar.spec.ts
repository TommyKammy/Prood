import { expect, test, type Locator } from "@playwright/test";
import { createSystemIdGenerator } from "@prood/application";
import type {
  CreateWorkspaceResponse,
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
  defaultWorkspaceClock,
  inviteUser,
  startE2EServer,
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

test("Timeline folds each subtree independently and filters children without orphan dependency lines", async ({ page }) => {
  const { now, today } = defaultWorkspaceClock();
  await page.clock.setFixedTime(now());
  server = await startE2EServer({ now });
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Timeline tree", "timeline-tree");
  const project = await createProject(server, jar, ws.id, "Planning");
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
    method: "POST", jar, json: { type: "blocks", expectedVersion: leaf.version, targetTaskId: other.id },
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
  await page.locator("[data-pane-group=related] > summary").click();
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
    const day = page.locator('[data-timeline-day="' + date + '"]');
    // Center the destination so drag auto-scroll cannot shift the date before mouseup.
    await day.evaluate(el => {
      const scroller = el.closest<HTMLElement>("[data-timeline-scroller]")!;
      const column = el.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      scroller.scrollLeft += column.left + column.width / 2 - (viewport.left + scroller.clientWidth / 2);
    });
    const from = (await source.boundingBox())!;
    const to = await day.evaluate(el => {
      const scroller = el.closest<HTMLElement>("[data-timeline-scroller]")!;
      const column = el.getBoundingClientRect();
      const left = scroller.getBoundingClientRect().left;
      const x = column.left + column.width / 2;
      return { x, y: column.bottom + 18, edgeDistance: Math.min(x - left, left + scroller.clientWidth - x) };
    });
    expect(to.edgeDistance).toBeGreaterThan(28);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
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
    // Reload can replace the bar and restore scroll between two layout reads.
    // Sample both coordinates together and retry only the read-only assertion.
    await expect.poll(() => block.evaluateAll(([el], date) => {
      const tick = document.querySelector(`[data-timeline-day="${date}"]`);
      if (!el || !tick) return null;
      const bounds = el.getBoundingClientRect();
      const header = tick.getBoundingClientRect();
      if (!bounds.height || !header.width) return null;
      return { offset: bounds.x - (header.x + header.width / 2), width: bounds.width };
    }, day(first))).toEqual({
      offset: expect.closeTo(-18, 0),
      width: 36 * (last - first + 1),
    });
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
    const scale = page.locator("[data-timeline-scale]");
    await scale.selectOption(zoom);
    await expect(scale).toHaveValue(zoom);
    const grip = mode === "move" ? bar : bar.locator(`[data-timeline-resize="${mode}"]`);
    // Zoom can replace the grip during scrolling. Hover resolves the replacement
    // and waits for it to be stable and receive pointer events before mouse-down.
    await grip.hover();
    const box = await visibleBox(grip);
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
      method: "POST", jar, json: { type: "blocks", expectedVersion: from.version, targetTaskId: to.id },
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
    { method: "POST", jar: adminJar, json: { expectedVersion: taskA.version, targetTaskId: taskB.id, type: "blocks" } },
  );
  expect(depAB.status).toBe(201);

  const depBC = await api<TaskDependencyResponse>(
    server.baseURL,
    `/api/v1/tasks/${taskB.id}/dependencies`,
    { method: "POST", jar: adminJar, json: { expectedVersion: taskB.version, targetTaskId: taskC.id, type: "blocks" } },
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
    await page1.locator("[data-pane-group=fields] > summary").click();
    await page1.locator("[data-task-pane-start]").fill(addDaysToIsoDate(dDEnd3, 3));
    await expect(
      page1.locator("[data-task-pane-banners] [role='alert']"),
    ).toContainText("Start date cannot be later than due date");
    // Restore valid start date
    await page1.locator("[data-task-pane-start]").fill(dDStart2);

    // TaskPane add dependency: taskD blocked_by taskA -> SVG edges increase 2 -> 3
    const related = page1.locator("[data-pane-group=related]");
    if (await related.getAttribute("open") === null) await related.locator(":scope > summary").click();
    await page1.locator("[data-task-pane-deps] summary").click();
    await page1.locator("[data-task-pane-dep-type]").selectOption("blocked_by");
    await page1.locator("[data-task-pane-dep-target]").selectOption(taskA.id);
    await page1.locator("[data-task-pane-dep-add]").click();
    await expect(page1.locator("[data-task-pane-dep-id]")).toHaveCount(1);
    await expect(page1.locator("[data-timeline-dep]")).toHaveCount(3);
    // SSE updates Tab 2 SVG dependency connectors to 3 as well
    await expect(page2.locator("[data-timeline-dep]")).toHaveCount(3, { timeout: 10_000 });

    // Hold autosave in flight while removing the dependency. DELETE must use
    // the version acknowledged by PATCH, even when the user clicks mid-save.
    const taskPath = `/api/v1/tasks/${taskD.id}`;
    const matchTask = (url: URL) => url.pathname === taskPath;
    let releaseSave!: () => void;
    const holdSave = new Promise<void>(resolve => { releaseSave = resolve; });
    await page1.route(matchTask, async route => {
      if (route.request().method() === "PATCH") await holdSave;
      await route.continue();
    });
    const saving = page1.waitForRequest(req => req.method() === "PATCH" && matchTask(new URL(req.url())));
    const deleting = page1.waitForRequest(req =>
      req.method() === "DELETE" && new URL(req.url()).pathname.startsWith(taskPath + "/dependencies/"),
    );
    try {
      await page1.locator("[data-task-pane-title]").fill("Side Task D edited");
      await saving;
      const remove = page1.locator("[data-task-pane-dep-remove]").first();
      await remove.click();
      await expect(remove).toBeDisabled();
    } finally {
      releaseSave();
    }
    const patched = await (await saving).response();
    await page1.unroute(matchTask);
    expect(patched?.ok()).toBe(true);
    expect((await deleting).postDataJSON().expectedVersion).toBe((await patched!.json()).task.version);
    await expect(page1.locator("[data-task-pane-dep-id]")).toHaveCount(0);
    await expect(page1.locator("[data-timeline-dep]")).toHaveCount(2);
    await expect(page2.locator("[data-timeline-dep]")).toHaveCount(2, { timeout: 10_000 });

    // Close TaskPane
    await page1.locator("[data-task-pane-close]").click();
    await expect(page1.locator("[data-task-pane-leave-dialog]")).toHaveCount(0);
    await expect(page1.locator("[data-task-pane]")).toHaveCount(0);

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
        // Drop in the day header because a multi-day bar can cover the cell center.
        targetPosition: { x: 42, y: 12 },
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

    // Verify 15a filter bar parity: mark taskD explicitly completed, then filter completion=open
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
          completedAt: new Date().toISOString(),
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
