import { expect, test, type Page } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, VIEWER_EMAIL, api, bootstrapAdmin,
  createProject, createWorkspace, inviteUser, startE2EServer } from "./helpers.js";

async function setup(page: Page) {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Team", "phase20");
    const project = await createProject(server, jar, ws.id, "Release");
    const path = "/api/v1/projects/" + project.id + "/views";
    const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
    async function login(client: Page, viewer = false) {
      await client.goto(server.baseURL);
      await client.fill('input[type=email]', viewer ? VIEWER_EMAIL : ADMIN_EMAIL);
      await client.fill('input[type=password]', viewer ? USER_PASSWORD : ADMIN_PASSWORD);
      await client.click("[data-login-form] button[type=submit]");
      await expect(client.locator("[data-login-form]")).toHaveCount(0);
      await client.goto(url + "&view=list");
      await expect(client.locator("[data-tab-revision]")).toBeVisible();
    }
    await login(page);
    return { server, jar, ws, url, path, project, login };
  } catch (error) { await server.close(); throw error; }
}

const order = (page: Page) => page.locator("[data-tab-key]").evaluateAll(all => all.map(n => n.getAttribute("data-tab-key")));
const tab = (page: Page, key: string) => page.locator('[data-tab-key="' + key + '"] [role=tab]');
const more = (page: Page) => page.locator("[data-views-more]");
async function save(page: Page, operation: () => Promise<unknown>, status = 200) {
  const response = page.waitForResponse(r => r.url().endsWith("/views/settings") && r.request().method() === "PUT");
  await operation();
  const r = await response;
  expect(r.status()).toBe(status);
  if (status === 200) await expect(page.locator("[data-tab-revision]")).toHaveAttribute("data-tab-revision", (await r.json()).settings.revision);
}

test("mixed tab drag, keyboard, default, hide, URL and undo survive reload", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  const { server, url, project } = await setup(page);
  try {
    await page.click("[data-add-view-tab]");
    await page.fill("[data-view-tab-name-input]", "Focus");
    await page.click("[data-view-tab-submit]");
    const saved = page.locator("[data-custom-view-tab]");
    await expect(saved).toHaveText("Focus");
    const id = (await saved.getAttribute("data-custom-view-tab"))!;
    const from = await saved.boundingBox();
    const to = await tab(page, "board").boundingBox();
    await page.mouse.move(from!.x + 10, from!.y + 12);
    await page.mouse.down();
    await page.mouse.move(to!.x + 5, to!.y + 12, { steps: 12 });
    await expect(page.locator("[data-tab-key=board]")).toHaveAttribute("data-insert", "before");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.locator("[data-insert]")).toHaveCount(0);
    await expect(page.locator("[data-tab-key]").last()).toHaveAttribute("data-tab-key", id);
    await page.mouse.move(from!.x + 10, from!.y + 12);
    await page.mouse.down();
    await page.mouse.move(to!.x + 5, to!.y + 12, { steps: 12 });
    await save(page, () => page.mouse.up());
    await expect.poll(async () => (await order(page)).slice(0,3)).toEqual(["list", id, "board"]);
    await save(page, () => tab(page, "list").press("Alt+ArrowRight"));
    await expect.poll(async () => (await order(page))[0]).toBe(id);
    await expect(tab(page, "list")).toBeFocused();
    await tab(page, "board").click({button:"right"});
    await save(page, () => page.click("[data-default-view-tab=board]"));
    await tab(page, "timeline").press("ArrowDown");
    await save(page, () => page.click("[data-tab-hide=timeline]"));
    await expect(tab(page, "timeline")).toHaveCount(0);
    await page.goto(url);
    await expect(tab(page, "board")).toHaveAttribute("aria-selected", "true");
    await expect.poll(async () => (await order(page))[0]).toBe(id);
    await page.goto(url + "&view=timeline");
    await expect(tab(page, "timeline")).toHaveAttribute("aria-selected", "true");
    await tab(page, "list").click();
    await expect(tab(page, "timeline")).toHaveCount(0);
    await page.locator('[data-project-id="' + project.id + '"]').first().click();
    await expect(tab(page,"board")).toHaveAttribute("aria-selected", "true");
    await more(page).click();
    await save(page, () => page.click("[data-tab-reset]"));
    await expect(tab(page, "timeline")).toBeVisible();
    await more(page).click();
    await save(page, () => page.click("[data-tab-undo]"));
    await expect(tab(page, "timeline")).toHaveCount(0);
    await more(page).click();
    await save(page, () => page.click("[data-tab-toggle=timeline]"));
    await expect(tab(page, "timeline")).toBeVisible();
  } finally { await server.close(); }
});

test("sharing, viewer overrides, stale saves and compact overflow", async ({ page, browser }) => {
  const { server, jar, ws, url, path, login } = await setup(page);
  const reader = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await inviteUser(server, jar, ws.id, VIEWER_EMAIL, "viewer");
    await save(page, () => tab(page, "board").press("Alt+ArrowLeft"));
    await login(reader, true);
    expect((await order(reader))[0]).toBe("list");
    await more(page).click();
    page.once("dialog", dialog => dialog.accept());
    await save(page, () => page.click("[data-tab-publish]"));
    await reader.reload();
    await expect(reader.locator("[data-tab-revision]")).toBeVisible();
    await expect.poll(async () => (await order(reader))[0]).toBe("board");
    await more(reader).click();
    await expect(more(reader)).toHaveAttribute("aria-expanded", "true");
    await more(reader).click();
    await expect(more(reader)).toHaveAttribute("aria-expanded", "false");
    await more(reader).click();
    await expect(reader.locator("[data-tab-publish]")).toHaveCount(0);
    await expect(reader.locator("[data-tab-open=notes]")).toBeVisible();
    await reader.keyboard.press("Escape");
    await expect(more(reader)).toBeFocused();
    await more(reader).click();
    await save(reader, () => reader.click("[data-tab-toggle=board]"));
    await expect(tab(reader,"board")).toHaveCount(0);
    await more(reader).click();
    await reader.click("[data-tab-open=calendar]");
    await expect(tab(reader,"calendar")).toHaveAttribute("aria-selected", "true");
    expect(await reader.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const stale = await page.context().newPage();
    await stale.goto(url + "&view=list");
    await expect(stale.locator("[data-tab-revision]")).toBeVisible();
    await tab(stale,"notes").click({button:"right"});
    await save(page, () => tab(page, "calendar").press("Alt+ArrowLeft"));
    await save(stale, () => stale.click("[data-tab-hide=notes]"), 409);
    await expect(stale.locator("[data-view-tabs-error]")).toBeVisible();
    await expect(stale.locator("[data-view-tabs-error]")).toContainText(/changed elsewhere|別の画面/);
    await expect(tab(stale,"notes")).toBeVisible();
    await stale.close();
    await more(page).click();
    page.once("dialog", dialog => dialog.accept());
    await save(page, () => page.click("[data-tab-reset-shared]"));
    const res = await api<{settings:{shared:unknown}}>(server.baseURL,path,{jar,method:"GET"});
    expect(res.data.settings.shared).toBeNull();
    await more(page).click();
    page.once("dialog", dialog => dialog.accept());
    await save(page, () => page.click("[data-tab-undo]"));
    const restored = await api<{settings:{shared:{order:string[]}}}>(server.baseURL,path,{jar,method:"GET"});
    expect(restored.data.settings.shared.order[0]).toBe("board");
    await reader.reload();
    await expect(reader.locator("[data-tab-revision]")).toBeVisible();
    await expect(tab(reader,"board")).toHaveCount(0);
  } finally { await reader.close(); await server.close(); }
});

test("hiding the open default chooses a visible replacement without changing a deep link", async ({ page }) => {
  const { server, url } = await setup(page);
  try {
    await tab(page, "board").click();
    await tab(page, "board").press("Shift+F10");
    await save(page, () => page.click("[data-default-view-tab=board]"));
    await page.click("[data-tab-options=board]");
    await save(page, () => page.click("[data-tab-hide=board]"));
    await expect(tab(page, "board")).toHaveCount(0);
    await expect(tab(page, "list")).toHaveAttribute("aria-selected", "true");
    await page.goto(url);
    await expect(page.locator("[data-tab-revision]")).toBeVisible();
    await expect(tab(page, "list")).toHaveAttribute("aria-selected", "true");
    await expect(tab(page, "board")).toHaveCount(0);
    await page.goto(url + "&view=board");
    await expect(page.locator("[data-tab-revision]")).toBeVisible();
    await expect(tab(page, "board")).toHaveAttribute("aria-selected", "true");
    await page.click("[data-tab-options=board]");
    await save(page, () => page.click("[data-tab-hide=board]"));
    await tab(page, "list").click();
    await expect(tab(page, "board")).toBeVisible();
  } finally { await server.close(); }
});

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

test("REV-02 a late settings response cannot cancel a newer live catalog update", async ({ page }) => {
  const { server, jar, path } = await setup(page);
  const committed = gate(), deliverSave = gate(), fetched = gate(), deliverCatalog = gate();
  try {
    await page.route("**/views/settings", async route => {
      const response = await route.fetch();
      committed.release();
      await deliverSave.waiting;
      await route.fulfill({ response });
    });
    const saved = page.waitForResponse("**/views/settings");
    await tab(page, "board").press("Alt+ArrowLeft");
    await committed.waiting;
    await page.route("**/views", async route => {
      const response = await route.fetch();
      if ((await response.json()).tabs.length) {
        fetched.release();
        await deliverCatalog.waiting;
      }
      await route.fulfill({ response });
    });
    const created = await api(server.baseURL, path, {
      jar, method: "POST", json: { name: "Created elsewhere", viewKind: "board" },
    });
    expect(created.status).toBe(201);
    await fetched.waiting;
    deliverSave.release();
    await expect(page.locator("[data-tab-revision]")).toHaveAttribute("data-tab-revision", (await (await saved).json()).settings.revision);
    deliverCatalog.release();
    await expect(page.locator("[data-custom-view-tab]")).toHaveText("Created elsewhere");
    expect((await order(page))[0]).toBe("board");
  } finally {
    deliverSave.release();
    deliverCatalog.release();
    await server.close();
  }
});

test("REV-03 serializes keyboard edits and rolls back a failed save to the last confirmed order", async ({ page }) => {
  const { server } = await setup(page);
  const first = gate(), proceed = gate();
  try {
    const revisions: string[] = [];
    await page.route("**/views/settings", async route => {
      revisions.push(route.request().postDataJSON().expectedRevision);
      if (revisions.length === 1) {
        first.release();
        await proceed.waiting;
      }
      if (revisions.length === 3) return route.abort("internetdisconnected");
      await route.continue();
    });
    const timeline = tab(page, "timeline");
    await timeline.press("Alt+ArrowLeft");
    await first.waiting;
    await expect(timeline).toBeFocused();
    await page.keyboard.press("Alt+ArrowLeft");
    expect((await order(page))[0]).toBe("timeline");
    await expect(page.locator("[data-tab-revision]")).toHaveAttribute("aria-busy", "true");
    expect(revisions).toHaveLength(1);
    proceed.release();
    await expect(page.locator("[data-tab-revision]")).not.toHaveAttribute("aria-busy", "true");
    expect(revisions).toHaveLength(2);
    expect(revisions[1]).not.toBe(revisions[0]);
    await timeline.press("Alt+ArrowRight");
    await expect(page.locator("[data-view-tabs-error]")).toBeVisible();
    expect((await order(page))[0]).toBe("timeline");
    await page.reload();
    await expect(page.locator("[data-tab-revision]")).toBeVisible();
    expect((await order(page))[0]).toBe("timeline");
  } finally { proceed.release(); await server.close(); }
});

test("REV-04 touch swipes scroll the labels and dragging the grip alone reorders tabs", async ({ browser }) => {
  const page = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  const { server } = await setup(page);
  try {
    const session = await page.context().newCDPSession(page);
    async function swipe(x: number, y: number, to: number) {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= 10; i++) {
        await session.send("Input.dispatchTouchEvent", {
          type: "touchMove", touchPoints: [{ x: x + (to - x) * i / 10, y }],
        });
      }
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    const initial = await order(page);
    const start = (await tab(page, "timeline").boundingBox())!;
    await swipe(start.x + 14, start.y + 20, 30);
    await expect.poll(() => page.locator(".prood-view-tab-list").evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    expect(await order(page)).toEqual(initial);
    await page.reload();
    await expect(page.locator("[data-tab-revision]")).toBeVisible();
    expect(await order(page)).toEqual(initial);
    const grip = (await page.locator("[data-tab-options=board]").boundingBox())!;
    const target = (await tab(page, "list").boundingBox())!;
    await save(page, () => swipe(grip.x + 15, grip.y + 20, target.x + 10));
    expect((await order(page))[0]).toBe("board");
  } finally { await page.close(); await server.close(); }
});

test("REV-05/06/07 preserve settings, filtered links and the previous history entry", async ({ page }) => {
  const { server, jar, ws, url, project } = await setup(page);
  try {
    const other = await createProject(server, jar, ws.id, "Other");
    await tab(page, "board").press("ArrowDown");
    await save(page, () => page.click("[data-default-view-tab=board]"));
    await page.goto(url + "&dueBucket=this_week");
    await expect(tab(page, "board")).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(/dueBucket=this_week/);
    const filtered = url + "&view=list&dueBucket=this_week";
    await page.goto(filtered);
    await expect(page.locator("[data-tab-revision]")).toBeVisible();
    const select = page.locator('[data-project-id="' + project.id + '"]').first();
    await select.click();
    await expect(tab(page, "board")).toHaveAttribute("aria-selected", "true");
    await page.goBack();
    await expect(page).toHaveURL(filtered);
    await expect(tab(page, "list")).toHaveAttribute("aria-selected", "true");
    await page.goto(url.replace(project.id, other.id) + "&view=settings");
    await expect(page.locator(".prood-settings-stack")).toBeVisible();
    await select.click();
    await expect(page.locator("#prood-proj-edit-name")).toHaveValue("Release");
    await expect(page.locator(".prood-settings-stack")).toBeVisible();
    await expect(page).toHaveURL(/view=settings/);
  } finally { await server.close(); }
});

test("REV-08 retry after an offline conflict reads the actual remote layout", async ({ page }) => {
  const { server, jar, path } = await setup(page);
  try {
    const bar = page.locator("[data-tab-revision]");
    const expectedRevision = await bar.getAttribute("data-tab-revision");
    const stored = await api<{settings:{revision:string}}>(server.baseURL, path + "/settings", {
      jar, method: "PUT", json: { scope: "personal", expectedRevision,
        layout: { order: await order(page), hidden: ["calendar"], defaultKey: "board" } },
    });
    expect(stored.status).toBe(200);
    await page.route("**/views", r => r.abort("internetdisconnected"), { times: 1 });
    await save(page, () => tab(page, "board").press("Alt+ArrowLeft"), 409);
    await expect(page.locator("[data-tab-retry]")).toBeVisible();
    await expect(page.locator("[data-view-tabs-error]")).not.toContainText(/Reloaded|読み込みました/);
    await page.click("[data-tab-retry]");
    await expect(bar).toHaveAttribute("data-tab-revision", stored.data.settings.revision);
    await expect(tab(page, "calendar")).toHaveCount(0);
    await expect(page.locator("[data-view-tabs-error]")).toHaveCount(0);
  } finally { await server.close(); }
});

test("REV-09 personal order can inherit either shared default or pin the list", async ({ page }) => {
  const { server, jar, path, url } = await setup(page);
  try {
    await save(page, () => tab(page, "board").press("Alt+ArrowLeft"));
    const shared = await api(server.baseURL, path + "/settings", {
      jar, method: "PUT", json: { scope: "shared",
        expectedRevision: await page.locator("[data-tab-revision]").getAttribute("data-tab-revision"),
        layout: { order: await order(page), hidden: [], defaultKey: "board" } },
    });
    expect(shared.status).toBe(200);
    await page.goto(url);
    await expect(tab(page, "board")).toHaveAttribute("aria-selected", "true");
    await save(page, () => tab(page, "timeline").press("Alt+ArrowLeft"));
    const created = await api(server.baseURL, path, {
      jar, method: "POST", json: { name: "Shared timeline", viewKind: "timeline", isDefault: true },
    });
    expect(created.status).toBe(201);
    await page.goto(url);
    await expect(page.locator("[data-custom-view-tab]")).toHaveAttribute("aria-selected", "true");
    await page.click("[data-tab-options=list]");
    await save(page, () => page.click("[data-default-view-tab=list]"));
    await page.goto(url);
    await expect(page.locator("[data-tab-revision]")).toBeVisible();
    await expect(tab(page, "list")).toHaveAttribute("aria-selected", "true");
    await more(page).click();
    await save(page, () => page.click("[data-tab-inherit]"));
    await page.goto(url);
    await expect(page.locator("[data-custom-view-tab]")).toHaveAttribute("aria-selected", "true");
    expect((await order(page)).slice(0, 3)).toEqual(["board", "timeline", "list"]);
  } finally { await server.close(); }
});

test("retrying the initial tab read restores defaults and respects explicit destinations", async ({ page }) => {
  const { server, jar, path, url } = await setup(page);
  try {
    const openOffline = async (target: string) => {
      // A late SSE ready reloads the workspace. Keep both reads offline so
      // the automatic refresh cannot remove Retry just before the click.
      const stream = gate();
      await page.route("**/workspaces/*/events*", async route => {
        await stream.waiting;
        await route.continue();
      }, { times: 1 });
      const views = server.baseURL + path;
      await page.route(views, route => route.abort("internetdisconnected"));
      const retry = page.locator("[data-tab-retry]");
      try {
        await page.goto(target);
        await expect(retry).toBeVisible();
        const refresh = page.waitForEvent("requestfailed", req => req.url() === views);
        stream.release();
        await refresh;
        await expect(retry).toBeEnabled();
      } finally {
        stream.release();
        await page.unroute(views);
      }
      await retry.click();
      await expect(page.locator("[data-tab-revision]")).toBeVisible();
      await expect(page.locator("[data-view-tabs-error]")).toHaveCount(0);
    };
    await tab(page, "board").press("ArrowDown");
    await save(page, () => page.click("[data-default-view-tab=board]"));
    await openOffline(url);
    await expect(tab(page, "board")).toHaveAttribute("aria-selected", "true", { timeout: 5000 });
    await openOffline(url + "&view=list");
    await expect(tab(page, "list")).toHaveAttribute("aria-selected", "true");

    const created = await api<{ tab: { id: string } }>(server.baseURL, path, {
      jar, method: "POST", json: { name: "Team timeline", viewKind: "timeline", isDefault: true },
    });
    expect(created.status).toBe(201);
    await openOffline(url + "&view=timeline&viewTab=" + created.data.tab.id);
    await expect(tab(page, created.data.tab.id)).toHaveAttribute("aria-selected", "true");
    await more(page).click();
    await save(page, () => page.click("[data-tab-reset]"));
    await openOffline(url);
    await expect(tab(page, created.data.tab.id)).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(target => target.searchParams.get("viewTab") === created.data.tab.id);
  } finally { await server.close(); }
});

test("explicitly selecting the initial list wins over a late default board", async ({ page }) => {
  const { server, jar, path, url } = await setup(page);
  const requested = gate(), release = gate();
  try {
    const saved = await api(server.baseURL, path, {
      jar, method: "POST", json: { name: "Default board", viewKind: "board", isDefault: true },
    });
    expect(saved.status).toBe(201);
    await page.route("**/views", async route => {
      requested.release();
      await release.waiting;
      await route.continue();
    });
    await page.goto(url);
    await requested.waiting;
    const list = tab(page, "list");
    await expect(list).toHaveAttribute("aria-selected", "true");
    await list.click();
    release.release();
    await expect(page.locator("[data-tab-revision]")).toBeVisible();
    await expect(page.locator("[data-custom-view-tab]")).toHaveText("Default board");
    await expect(list).toHaveAttribute("aria-selected", "true", { timeout: 3000 });
    await expect(page.locator("[data-list-toolbar]")).toBeVisible();
    await expect(page).toHaveURL(target => target.searchParams.get("view") === "list");
  } finally { release.release(); await server.close(); }
});
