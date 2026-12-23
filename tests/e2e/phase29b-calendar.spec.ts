import { expect, test, type Page } from "@playwright/test";
import type { MyTasksResponse } from "@prood/contracts";
import { addDaysToIsoDate } from "@prood/domain";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Phase 29 PR-B: Calendar week view, Pointer drag/resize, unscheduled drag-place, keyboard focus, and 390px layout", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    }
  });

  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Cal Studio", "cal-studio");
    const prj = await createProject(server, adminJar, ws.id, "Schedule");
    const today = (
      await api<MyTasksResponse>(server.baseURL, `/api/v1/workspaces/${ws.id}/my-tasks`, { jar: adminJar })
    ).data.asOfDate;

    // Place a 2-day task safely in the middle of the current week (Tue–Wed)
    // so ArrowLeft (-1d -> Mon–Tue) and Shift+ArrowRight (+1d end -> Mon–Wed) stay inside the visible week.
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const weekStart = addDaysToIsoDate(today, -dow);
    const startDay = addDaysToIsoDate(weekStart, 2);
    const endDay = addDaysToIsoDate(weekStart, 3);
    const resizeEndDay = addDaysToIsoDate(weekStart, 4);
    const spanTask = await createTask(server, adminJar, prj.id, {
      title: "Week Span",
      startOn: startDay,
      dueOn: endDay,
    });
    const unschedTask = await createTask(server, adminJar, prj.id, {
      title: "Tray Item",
    });

    await loginPage(page, server.baseURL);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${prj.id}&view=calendar`);
    await expect(page.locator('[data-schedule-view="calendar"]')).toBeVisible();

    // No HTML5 draggable attributes, no invalid grid roles, and no inline style attributes at rest
    expect(await page.locator('[data-schedule-view="calendar"] [draggable="true"]').count()).toBe(0);
    expect(await page.locator('[data-schedule-view="calendar"] [role="grid"]').count()).toBe(0);
    expect(await page.locator('[data-schedule-view="calendar"] [style]').count()).toBe(0);

    // Switch to Week view & verify persistence across reload + year in heading
    await page.click('[data-calendar-scale="week"]');
    await expect(page.locator("[data-calendar-week]")).toHaveCount(1);
    await expect(page.locator("[data-calendar-day]")).toHaveCount(7);
    expect(await page.locator(".prood-calendar-heading").textContent()).toMatch(/\b20\d{2}\b/);
    await page.reload();
    await expect(page.locator("[data-calendar-week]")).toHaveCount(1);

    // Unscheduled tray pointer drag onto startDay cell
    const placePatch = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes(unschedTask.id) && res.ok(),
    );
    await page
      .locator(`[data-calendar-unscheduled-task="${unschedTask.id}"]`)
      .dragTo(page.locator(`[data-calendar-day="${startDay}"]`));
    await placePatch;
    await expect(
      page.locator(`[data-calendar-day="${startDay}"] [data-calendar-task="${unschedTask.id}"]`),
    ).toBeVisible();

    // Pointer resize-end drag on spanTask end handle (Wed -> Thu)
    const spanBar = page.locator(`.prood-calendar-span-bar[data-calendar-task="${spanTask.id}"]`).first();
    await spanBar.hover();
    const resizePatch = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes(spanTask.id) && res.ok(),
    );
    await spanBar
      .locator('[data-calendar-resize="end"]')
      .dragTo(page.locator(`[data-calendar-day="${resizeEndDay}"]`), { force: true });
    await resizePatch;
    await expect(
      page.locator(`.prood-calendar-span-bar[data-calendar-task="${spanTask.id}"][data-calendar-span-end="${resizeEndDay}"]`),
    ).toBeVisible();

    // Keyboard ArrowLeft moves spanTask -1 day and keeps focus without manual refocus (T2 + T3)
    await spanBar.focus();
    const moveLeftPatch = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes(spanTask.id) && res.ok(),
    );
    await page.keyboard.press("ArrowLeft");
    await moveLeftPatch;
    const movedStart = addDaysToIsoDate(startDay, -1);
    await expect(
      page.locator(`.prood-calendar-span-bar[data-calendar-task="${spanTask.id}"][data-calendar-span-start="${movedStart}"]`),
    ).toBeVisible();
    await expect(spanBar).toBeFocused();

    // Shift+ArrowRight extends dueOn by +1 day (back to resizeEndDay) while keeping focus
    const resizeKeyPatch = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes(spanTask.id) && res.ok(),
    );
    await page.keyboard.press("Shift+ArrowRight");
    await resizeKeyPatch;
    await expect(
      page.locator(`.prood-calendar-span-bar[data-calendar-task="${spanTask.id}"][data-calendar-span-end="${resizeEndDay}"]`),
    ).toBeVisible();
    await expect(spanBar).toBeFocused();

    // H2: ArrowDown (+7d) in Week view advances week range and keeps focus on the moved bar
    const beforeRange = await page.locator("[data-calendar-week-range]").getAttribute("data-calendar-week-range");
    const moveDownPatch = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes(spanTask.id) && res.ok(),
    );
    await page.keyboard.press("ArrowDown");
    await moveDownPatch;
    await expect(page.locator("[data-calendar-week-range]")).not.toHaveAttribute("data-calendar-week-range", beforeRange!);
    await expect(spanBar).toBeFocused();

    // T4: Mobile 390px viewport keeps 600px grid scrollable without overflowing the page
    await page.setViewportSize({ width: 390, height: 844 });
    const layoutMetrics = await page.evaluate(() => {
      const grid = document.querySelector(".prood-calendar-grid");
      const scroll = document.querySelector(".prood-calendar-scroll");
      return {
        gridWidth: grid ? grid.getBoundingClientRect().width : 0,
        scrollOverflow: scroll ? scroll.scrollWidth > scroll.clientWidth : false,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    expect(layoutMetrics.gridWidth).toBeGreaterThanOrEqual(600);
    expect(layoutMetrics.scrollOverflow).toBe(true);
    expect(layoutMetrics.pageOverflow).toBe(false);
    expect(await page.locator('[data-schedule-view="calendar"] [style]').count()).toBe(0);
    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});
