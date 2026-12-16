import { expect, test, type Browser, type Locator } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createWorkspace,
  startE2EServer,
} from "./helpers.js";

test("Personal project and favorite orders persist independently via drag and keyboard", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Design", "sidebar-order");
    const projects = [];
    for (const name of ["Alpha", "Bravo", "Charlie"]) {
      const p = await createProject(server, jar, ws.id, name);
      projects.push(p);
      const res = await api(server.baseURL, `/api/v1/workspaces/${ws.id}/me/favorites`, {
        jar, method: "PUT", json: { targetType: "project", targetId: p.id },
      });
      expect(res.status).toBe(200);
    }
    await page.goto(server.baseURL);
    await page.fill('input[name="email"]', ADMIN_EMAIL);
    await page.fill('input[name="password"]', ADMIN_PASSWORD);
    await page.click("[data-login-form] button[type=submit]");
    const rows = page.locator("[data-project-id] .prood-project-name");
    const favorites = page.locator('[data-favorite-type="project"] .prood-project-name');
    const original = ["Alpha", "Bravo", "Charlie"];
    await expect(rows).toHaveText(original);
    await expect(favorites).toHaveCount(3);
    const initialFavorites = await favorites.allTextContents();
    const current = page.locator("[data-project-header] h1");
    await expect(current).toHaveText("Alpha");
    const orderUrl = `/api/v1/workspaces/${ws.id}/me/sidebar-project-order`;
    const writes: string[] = [];
    page.on("request", req => { if (req.url().endsWith(orderUrl)) writes.push(req.postDataJSON().scope); });
    async function drag(source: Locator, target: Locator) {
      const a = (await source.boundingBox())!;
      const b = (await target.boundingBox())!;
      await page.mouse.move(a.x + 8, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + 8, b.y + 2, { steps: 8 });
      await expect(page.locator('[data-insert="before"] .prood-project-name')).toHaveText("Alpha");
    }
    await drag(rows.last(), rows.first());
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.locator("[data-insert]")).toHaveCount(0);
    await expect(rows).toHaveText(original);
    expect(writes).toEqual([]);

    const saved = () => page.waitForResponse(r => r.url().endsWith(orderUrl) && r.status() === 200);
    await drag(rows.last(), rows.first());
    await Promise.all([saved(), page.mouse.up()]);
    await expect(rows).toHaveText(["Charlie", "Alpha", "Bravo"]);
    await expect(current).toHaveText("Alpha");
    await expect(favorites).toHaveText(initialFavorites);
    const firstFavorite = page.locator('[data-favorite-type="project"]').first();
    await Promise.all([saved(), firstFavorite.press("Alt+ArrowDown")]);
    const moved = [initialFavorites[1]!, initialFavorites[0]!, initialFavorites[2]!];
    await expect(favorites).toHaveText(moved);
    await expect(page.locator('[data-favorite-type="project"]').nth(1)).toBeFocused();
    expect(writes).toEqual(["projects", "favorites"]);
    await page.reload();
    await expect(rows).toHaveText(["Charlie", "Alpha", "Bravo"]);
    await expect(favorites).toHaveText(moved);
    await expect(current).toHaveText("Alpha");

    // Queue another move before the first response and ensure the current row follows.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/me/sidebar-project-order", async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    const charlie = page.locator(`[data-project-id="${projects[2]!.id}"]`);
    await charlie.press("Alt+ArrowDown");
    await expect(rows).toHaveText(["Alpha", "Charlie", "Bravo"]);
    await charlie.press("Alt+ArrowDown");
    await expect(rows).toHaveText(original);
    const resumed = saved();
    release();
    await resumed;
    await expect.poll(() => writes.length).toBe(4);
    await expect.poll(async () => {
      const res = await page.request.get(server.baseURL + `/api/v1/workspaces/${ws.id}/projects`);
      return (await res.json()).sidebarProjectIds;
    }).toEqual(projects.map(p => p.id));
    await expect(rows).toHaveText(original);
    await page.route("**/me/sidebar-project-order", route => route.fulfill({ status: 403, json: {} }));
    await charlie.press("Alt+ArrowUp");
    await expect(page.locator(".prood-order-error")).toBeVisible();
    await expect(rows).toHaveText(original);
    await expect(current).toHaveText("Alpha");
    await page.reload();
    await expect(rows).toHaveText(original);
    await expect(favorites).toHaveText(moved);

    await page.unroute("**/me/sidebar-project-order");
    await page.locator("[data-sidebar-toggle]").click();
    const picker = page.locator('[data-sidebar-rail-open="projects"]');
    await picker.click();
    await Promise.all([saved(), charlie.press("Alt+ArrowUp")]);
    await expect(rows).toHaveText(["Alpha", "Charlie", "Bravo"]);
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    await expect(charlie).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toBeFocused();
  } finally {
    await server.close();
  }
});

for (const width of [375, 1024]) {
  const mode = width === 375 ? "mobile drawer" : "collapsed sidebar";
  test(`Touch drag from a project icon in the ${mode} survives pointer capture transfer`, async ({ browser }) => {
    await verifyTouchDrag(browser, width);
  });
}

async function verifyTouchDrag(browser: Browser, width: number) {
  const server = await startE2EServer();
  const page = await browser.newPage({ hasTouch: true, viewport: { width, height: 740 } });
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Mobile", "mobile-order");
    await createProject(server, jar, ws.id, "First");
    await createProject(server, jar, ws.id, "Second");
    await createProject(server, jar, ws.id, "Third");
    await page.goto(server.baseURL);
    await page.fill('input[name="email"]', ADMIN_EMAIL);
    await page.fill('input[name="password"]', ADMIN_PASSWORD);
    await page.click("[data-login-form] button[type=submit]");
    await expect(page.locator("[data-project-header] h1")).toHaveText("First");
    if (width > 760) await page.locator("[data-sidebar-toggle]").tap();
    const picker = page.locator(width === 375 ? "[data-mobile-menu]" : '[data-sidebar-rail-open="projects"]');
    await picker.tap();
    const selector = '[data-order-scope="projects"] [data-project-id]';
    const rows = page.locator(selector);
    await expect(rows.locator(".prood-project-name")).toHaveText(["First", "Second", "Third"]);
    await expect(rows.last()).toBeVisible();
    // Synthetic DOM events don't trigger the browser's implicit touch capture.
    const cdp = await page.context().newCDPSession(page);
    // A sidebar refresh can replace every row. Read both points in one browser frame.
    const points = await page.waitForFunction(selector => {
      const rows = document.querySelectorAll(selector);
      const source = rows[2];
      const target = rows[0];
      if (rows.length !== 3 || !source?.firstElementChild || !target) return null;
      const icon = source.firstElementChild.getBoundingClientRect();
      const x = icon.x + icon.width / 2;
      const from = icon.y + icon.height / 2;
      const to = target.getBoundingClientRect().y + 5;
      if (!icon.width || !icon.height || !source.contains(document.elementFromPoint(x, from)) ||
          !target.contains(document.elementFromPoint(x, to))) return null;
      return { x, from, to };
    }, selector, { timeout: 15_000 });
    const coordinates = await points.jsonValue();
    await points.dispose();
    if (!coordinates) throw new Error("Missing project drag coordinates");
    const { x, from, to } = coordinates;
    for (let i = 0; i <= 8; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: i === 0 ? "touchStart" : "touchMove",
        touchPoints: [{ x, y: from + (to - from) * i / 8 }],
      });
    }
    await expect(page.locator('[data-insert="before"] .prood-project-name')).toHaveText("First");
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/me/sidebar-project-order") && r.ok()),
      cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }),
    ]);
    await expect(page.locator("[data-project-header] h1")).toHaveText("First");
    await page.reload();
    await picker.tap();
    await expect(rows.locator(".prood-project-name")).toHaveText(["Third", "First", "Second"]);
  } finally {
    await page.close();
    await server.close();
  }
}
