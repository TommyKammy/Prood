import { expect, test } from "@playwright/test";
import { addDaysToIsoDate, formatDateInTimezone } from "@prood/domain";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
} from "./helpers.js";

test("Relative due filters follow the list, timeline, URL and saved tabs", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Dates", "relative-dates");
    const project = await createProject(server, jar, ws.id, "Schedule");
    const today = formatDateInTimezone(new Date(), "UTC");
    const thisWeek = await createTask(server, jar, project.id, {
      title: "This week", dueOn: today,
    });
    const nextWeek = await createTask(server, jar, project.id, {
      title: "Next week", dueOn: addDaysToIsoDate(today, 7),
    });
    const undated = await createTask(server, jar, project.id, { title: "No date" });
    const base = `${server.baseURL}/?workspace=${ws.id}&project=${project.id}`;
    await page.goto(server.baseURL);
    await page.fill('input[name="email"]', ADMIN_EMAIL);
    await page.fill('input[name="password"]', ADMIN_PASSWORD);
    await page.click("[data-login-form] button[type=submit]");
    await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
    await page.goto(base + "&view=list");
    const rows = page.locator("[data-task-row]");
    const timeline = page.locator("[data-timeline-row]");
    await expect(rows).toHaveCount(3);
    await page.click("[data-list-tool=filter]");
    await page.click("[data-quick-filter=this_week]");
    await expect(rows).toHaveCount(1);
    await expect(rows).toHaveAttribute("data-task-row", thisWeek.id);
    await expect(page).toHaveURL(/dueBucket=this_week/);
    await expect(page).not.toHaveURL(/asOfDate=/);
    await page.keyboard.press("Escape");
    await page.click("[data-nav-view=timeline]");
    await expect(timeline).toHaveAttribute("data-timeline-row", thisWeek.id);
    await page.click("[data-timeline-tool=filter]");
    await page.click("[data-quick-filter=next_week]");
    await expect(timeline).toHaveAttribute("data-timeline-row", nextWeek.id);
    await expect(page).toHaveURL(/dueBucket=next_week/);
    await page.reload();
    await expect(timeline).toHaveAttribute("data-timeline-row", nextWeek.id);
    await page.click("[data-nav-view=list]");
    await expect(rows).toHaveAttribute("data-task-row", nextWeek.id);

    await page.click("[data-add-view-tab]");
    await page.fill("[data-view-tab-name-input]", "Next week only");
    await page.selectOption("[data-view-tab-kind-select]", "timeline");
    await page.check("[data-view-tab-save-filters]");
    await page.click("[data-view-tab-submit]");
    await expect(page.locator("[data-custom-view-tab]")).toHaveText("Next week only");
    await page.goto(base + "&view=list&dueBucket=none");
    await expect(rows).toHaveAttribute("data-task-row", undated.id);
    await page.click("[data-list-tool=filter]");
    await expect(page.locator("[data-quick-filter=none]")).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await page.click("[data-custom-view-tab]");
    await expect(timeline).toHaveAttribute("data-timeline-row", nextWeek.id);
    await expect(page).toHaveURL(/dueBucket=next_week/);
    await expect(page).not.toHaveURL(/asOfDate=/);

    // A deep link can mix bucket and week tokens without dropping legacy values.
    await page.goto(base + "&view=list&dueBucket=this_week&dueBucket=none");
    await expect(rows).toHaveCount(2);
    await expect(page.locator(`[data-task-row="${nextWeek.id}"]`)).toHaveCount(0);
    await page.click("[data-list-tool=filter]");
    await page.click("[data-filter-chip=dueBucket]");
    await expect(rows).toHaveCount(3);
  } finally {
    await server.close();
  }
});
