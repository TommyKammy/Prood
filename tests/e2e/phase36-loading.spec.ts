import { expect, test } from "@playwright/test";
import { api, startE2EServer } from "./helpers.js";
import { setupBoard } from "./phase32-board.js";

test("Japanese list avoids English view copy and retries schedule CSS once across both views", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, url, a } = await setupBoard(server, page);
    expect((await api(server.baseURL, "/api/v1/me/preferences", {
      jar, method: "PATCH", json: {
        expectedUpdatedAt: (await api<{preferences: {updatedAt: string | null}}>(
          server.baseURL, "/api/v1/me/preferences", { jar: jar },
        )).data.preferences.updatedAt,
        locale: "ja",
      },
    })).status).toBe(200);
    const english: string[] = [];
    const requestsByPath: string[] = [];
    page.on("request", request => {
      requestsByPath.push(new URL(request.url()).pathname);
      if (request.url().includes("/chunks/views-en-")) english.push(request.url());
    });
    let requests = 0;
    await page.route("**/assets/schedule-*.css", route =>
      ++requests === 1 ? route.abort() : route.continue());
    await page.goto(url.replace("view=board", "view=list"));
    await expect(page.locator('[data-task-row="' + a.id + '"]')).toBeVisible();
    await expect(page.locator("[data-nav-view=list]")).toHaveText("一覧");
    expect(english).toEqual([]);
    const first = (suffix: string) => requestsByPath.findIndex(path => path.endsWith(suffix));
    expect(first("/tasks")).toBeGreaterThanOrEqual(0);
    for (const suffix of ["/me/recents", "/me/favorites", "/task-templates", "/project-templates"]) {
      expect(first(suffix), suffix).toBeGreaterThan(first("/tasks"));
    }
    expect(requests).toBe(0);
    await expect(page.locator("link[data-prood-feature-css]")).toHaveCount(0);
    for (const view of ["timeline", "calendar"]) {
      await page.locator("[data-nav-view=" + view + "]").click();
      await expect(page.locator("[data-schedule-view=" + view + "]")).toBeVisible();
      await expect(page.locator("link[data-prood-feature-css=schedule]")).toHaveCount(1);
      expect(await page.evaluate(() => Array.from(document.styleSheets)
        .some(sheet => sheet.href?.includes("/assets/schedule-")))).toBe(true);
    }
    expect(requests).toBe(2);
  } finally {
    await server.close();
  }
});
