import { expect, test, type Locator } from "@playwright/test";
import type {
  MeResponse,
  TaskResponse,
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
  defaultWorkspaceClock,
  inviteUser,
  startE2EServer,
  type E2EServer,
} from "./helpers.js";
import { attachHealthListeners, assertCleanHealth, signIn } from "./stage3-19-helpers.js";

test.describe.configure({ mode: "parallel" });

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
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
  expect(JSON.parse(writes[0]!).idempotencyKey).toBeTruthy();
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
  expect((await patchTask(server, jar, hidden.id, { completedAt: new Date().toISOString(), expectedVersion: hidden.version })).status).toBe(200);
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
  await comments.locator("[data-comment-mode=markdown]").click();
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
  const { now, today } = defaultWorkspaceClock();
  await page.clock.setFixedTime(now());
  server = await startE2EServer({ now });
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Compact families", "compact-families");
  const project = await createProject(server, jar, ws.id, "Design");
  const section = await api<{ section: { id: string } }>(server.baseURL, "/api/v1/projects/" + project.id + "/sections", {
    method: "POST", jar, json: { name: "Research" },
  });
  const sectionId = section.data.section.id;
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

