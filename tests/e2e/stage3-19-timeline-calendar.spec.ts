import { expect, test, type Page } from "@playwright/test";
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
  inviteUser,
  startE2EServer,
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
    await page1.locator("[data-timeline-zoom='week']").click();
    await expect(page1.locator("[data-timeline-zoom='week']")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page1.locator("[data-timeline-zoom='month']").click();
    await expect(page1.locator("[data-timeline-zoom='month']")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page1.locator("[data-timeline-zoom='day']").click();
    await expect(page1.locator("[data-timeline-zoom='day']")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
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
    await expect(page1.locator(`[data-calendar-task='${taskA.id}']`)).toHaveCount(5);

    // Multi-day Calendar occurrence drag: dragging Day 3 of Milestone A onto Day 4 shifts by +1 day (not +3)
    const dA3 = addDaysToIsoDate(d0, 2);
    const dA4 = addDaysToIsoDate(d0, 3);
    const dAShiftedStart = addDaysToIsoDate(d0, 1);
    await page1
      .locator(`[data-calendar-task='${taskA.id}'][data-calendar-task-day='${dA3}']`)
      .dragTo(page1.locator(`[data-calendar-day='${dA4}']`));
    await expect(
      page1.locator(`[data-calendar-task='${taskA.id}'][data-calendar-task-day='${d0}']`),
    ).toHaveCount(0);
    await expect(
      page1.locator(
        `[data-calendar-task='${taskA.id}'][data-calendar-task-day='${dAShiftedStart}']`,
      ),
    ).toHaveCount(1);
    // Shift Milestone A back by -1 day via keyboard arrow on the focused chip
    await page1
      .locator(
        `[data-calendar-task='${taskA.id}'][data-calendar-task-day='${dAShiftedStart}']`,
      )
      .focus();
    await page1.keyboard.press("ArrowLeft");
    await expect(
      page1.locator(`[data-calendar-task='${taskA.id}'][data-calendar-task-day='${d0}']`),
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

    await page1.locator("[data-task-filter='completion']").selectOption("incomplete");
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
    // Viewer has zero resize handles
    await expect(viewerPage.locator("[data-timeline-resize]")).toHaveCount(0);
    const viewerBarA = viewerPage.locator(`[data-timeline-bar='${taskA.id}']`);
    await viewerBarA.focus();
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

    // Measure initial Timeline render (navigation + lazy chunk load + 250 bars + 80 SVG paths)
    const t0 = performance.now();
    await page.locator("[data-nav-view='timeline']").click();
    await expect(page.locator("[data-timeline-bar]")).toHaveCount(250, {
      timeout: 20_000,
    });
    await expect(page.locator("[data-timeline-dep]")).toHaveCount(80);
    const initialRenderMs = performance.now() - t0;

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
      await page.locator(`[data-timeline-zoom='${z}']`).click();
      await expect(page.locator(`[data-timeline-zoom='${z}']`)).toHaveAttribute(
        "aria-pressed",
        "true",
      );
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
      tasks: 250,
      dependencies: 80,
      initialRenderMs: Number(initialRenderMs.toFixed(2)),
      panP50Ms: Number(median(panDurations).toFixed(2)),
      panMaxMs: Number(Math.max(...panDurations).toFixed(2)),
      zoomP50Ms: Number(median(zoomDurations).toFixed(2)),
      zoomMaxMs: Number(Math.max(...zoomDurations).toFixed(2)),
    };
    console.log(`[PR19_TIMELINE_BENCH] ${JSON.stringify(metrics)}`);

    // Generous regression ceilings to catch catastrophic O(n^2) regressions without CI flakiness
    expect(metrics.initialRenderMs).toBeLessThan(10_000);
    expect(metrics.panMaxMs).toBeLessThan(2_000);
    expect(metrics.zoomMaxMs).toBeLessThan(2_000);

    await assertCleanHealth(page, health);
  } finally {
    await ctx.close();
  }
});
