import { expect, test } from "@playwright/test";
import { VIEWER_EMAIL, USER_PASSWORD, inviteUser, ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace, startE2EServer } from "./helpers.js";

test("workspace admin registers an app, edits grants and suspends and resumes it", async ({ page }) => {
  const server = await startE2EServer({
    sourceUrlPolicy: { nodeEnv: "development", allowHttpLocalhost: true },
  });
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Apps", "apps-" + Date.now());
    const project = await createProject(server, jar, ws.id, "ERP Project", "workspace");
    const url = server.baseURL + "/api/v1/workspaces/" + ws.id + "/business-apps";
    async function current() {
      const response = await page.request.get(url);
      expect(response.ok()).toBe(true);
      return (await response.json()).apps[0];
    }
    await page.goto(server.baseURL);
    await page.fill('input[name="email"]', ADMIN_EMAIL);
    await page.fill('input[name="password"]', ADMIN_PASSWORD);
    await page.click('[data-login-form] button[type="submit"]');
    await page.click('[data-nav-view="settings"]');
    await page.click('[data-settings-category="business-apps"]');
    const dialog = page.getByRole("dialog");
    const card = page.locator(".prood-business-apps article").filter({ hasText: "ERP Sync" });
    await page.getByRole("button", { name: /Register app|アプリを登録/ }).click();
    await dialog.getByLabel(/App name|アプリ名/).fill("ERP Sync");
    await dialog.locator('input[type="url"]').fill("https://erp.example");
    await expect(dialog.locator(":checked[type=checkbox]")).toHaveCount(0);
    await dialog.locator("[type=submit]").click();
    await expect(card).toBeVisible();
    expect(await current()).toMatchObject({ operations: [], projectIds: [], version: 1 });
    const edit = () => card.getByRole("button", { name: /Edit permissions|許可を編集/ }).click();
    await edit();
    await dialog.getByLabel(/ERP Project/).check();
    const notify = dialog.getByLabel(/task\.notify$/);
    await expect(notify).toBeDisabled();
    await dialog.getByLabel(/task\.read$/).check();
    await notify.check();
    await dialog.locator("[type=submit]").click();
    await expect(card).toContainText("task.read");
    expect(await current()).toMatchObject({ operations: ["task.read", "task.notify"], projectIds: [project.id], version: 2 });
    await edit();
    await expect(dialog.getByLabel(/task\.read$/)).toBeChecked();
    await expect(notify).toBeChecked();
    await dialog.getByLabel(/task\.read$/).uncheck();
    await expect(notify).not.toBeChecked();
    await dialog.locator("[type=submit]").click();
    await expect(dialog).toHaveCount(0);
    await expect(card).toBeVisible();
    expect(await current()).toMatchObject({ operations: [], projectIds: [project.id], version: 3 });
    const stop = card.getByRole("button", { name: /Suspend|停止/ });
    const resume = card.getByRole("button", { name: /Resume|再開/ });
    const confirm = card.getByRole("button", { name: /Confirm change|変更を確定/ });
    await stop.click();
    await card.getByRole("button", { name: /Cancel|キャンセル/ }).click();
    expect((await current()).version).toBe(3);
    await stop.click();
    await confirm.click();
    await expect(resume).toBeVisible();
    expect((await current()).status).toBe("suspended");
    await resume.click();
    await confirm.click();
    await expect(stop).toBeVisible();
    expect(await current()).toMatchObject({ status: "active", version: 5 });
    await edit();
    const stale = await current();
    const concurrent = await page.request.patch(url + "/" + stale.id, {
      data: { expectedVersion: 5, status: "suspended" },
    });
    expect(concurrent.ok()).toBe(true);
    await dialog.getByLabel(/task.create/).check();
    await dialog.locator("[type=submit]").click();
    await expect(dialog.getByRole("alert")).toContainText(/changed|更新されました/);
    await expect(dialog.locator("[type=submit]")).toBeDisabled();
    expect(await current()).toMatchObject({ status: "suspended", operations: [], version: 6 });
    await dialog.press("Escape");
    await page.reload();
    await page.click('[data-nav-view="settings"]');
    await page.click('[data-settings-category="business-apps"]');
    await card.getByRole("button", { name: /Change origin|オリジンを変更/ }).click();
    await expect(dialog).toContainText("https://erp.example");
    await dialog.locator('input[type="url"]').fill("https://erp.example/path");
    await dialog.locator("[type=submit]").click();
    await expect(dialog.getByRole("alert")).not.toBeEmpty();
    expect((await current()).version).toBe(6);
    await dialog.locator('input[type="url"]').fill("https://next.example");
    await dialog.locator("[type=submit]").click();
    await expect(card).toContainText("https://next.example");
    expect(await current()).toMatchObject({ origin: "https://next.example", status: "suspended", version: 7 });
    await card.getByRole("button", { name: /Change origin|オリジンを変更/ }).click();
    await dialog.getByLabel(/http:\/\/localhost/).fill("http://localhost:3100");
    await dialog.locator("[type=submit]").click();
    await expect(card).toContainText("http://localhost:3100");
    await card.getByRole("button", { name: /Delete registration|登録を削除/ }).click();
    expect((await current()).version).toBe(8);
    await card.getByRole("button", { name: /Confirm deletion|削除を確定/ }).click();
    await expect(page.locator(".prood-business-apps")).toContainText(/No business apps|登録済みの業務アプリはありません/);
    expect(await current()).toBeUndefined();
  } finally {
    await server.close();
  }
});

test("source records are readable before triage and in task detail without interpreting labels as HTML", async ({ page, browser }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Sources", "sources-" + Date.now());
    const base = "/api/v1/workspaces/" + ws.id;
    const settings = await api<{ settings: { updatedAt: string } }>(server.baseURL, base + "/settings", { jar });
    expect((await api(server.baseURL, base + "/settings", { jar, method: "PATCH",
      json: { expectedUpdatedAt: settings.data.settings.updatedAt, devProjectsEnabled: true } })).status).toBe(200);
    const project = await createProject(server, jar, ws.id, "Review", "workspace");
    expect((await api(server.baseURL, "/api/v1/projects/" + project.id + "/dev-settings/enable",
      { jar, method: "POST", json: { prefix: "REV" } })).status).toBe(200);
    const task = await createTask(server, jar, project.id, { title: "Review materials", triageState: "pending" });
    const plain = await createTask(server, jar, project.id, { title: "No references", triageState: "pending" });
    const label = "=<img src=x onerror=alert(1)>" + "長".repeat(68);
    const owner = await server.db.kysely.selectFrom("users").select("id").where("email", "=", ADMIN_EMAIL).executeTakeFirstOrThrow();
    for (const [name, status, state] of [["CRM", "suspended", "resolved"], ["LMS", "deleted", "deleted"]] as const) {
      const origin = "https://" + name.toLowerCase() + ".example";
      const id = "app_" + (name === "CRM" ? "1" : "2").repeat(26);
      await server.db.kysely.insertInto("business_apps").values({
        id, workspace_id: ws.id, display_name: name, owner_id: owner.id, origin, status,
        project_ids_json: JSON.stringify([project.id]), operations_json: "[]", version: 1,
      }).execute();
      await server.db.kysely.insertInto("task_source_links").values({
        task_id: task.id, app_id: id, record_type: "course", record_id: "C-012", purpose: "review",
        record_label: name === "CRM" ? label : null, url: origin + "/C-012", source_state: state, source_version: 2,
      }).execute();
    }
    await page.goto(server.baseURL);
    await page.fill('input[name="email"]', ADMIN_EMAIL);
    await page.fill('input[name="password"]', ADMIN_PASSWORD);
    await page.click('[data-login-form] button[type="submit"]');
    await page.click('[data-builtin-view-tab="dev-flow"]');
    await page.click('[data-dev-flow-tab="triage"]');
    const card = page.locator('[data-triage-item="' + task.id + '"]');
    await expect(card.locator(".prood-sources a")).toHaveCount(2);
    await expect(card.locator(".prood-sources")).toContainText("review");
    await expect(page.locator('[data-triage-item="' + plain.id + '"] .prood-sources')).toHaveCount(0);
    await card.locator("[data-triage-open-task]").click();
    const section = page.locator(".prood-task-pane .prood-sources");
    await expect(section.locator("a")).toHaveCount(2);
    await expect(section.locator("img")).toHaveCount(0);
    for (const text of [label, "C-012", "CRM", "LMS", /アプリ停止中|App suspended/, /アプリ削除済み|App deleted/,
      /元のアプリで解消済み|Resolved in source app/, /元のアプリで削除済み|Deleted in source app/]) {
      await expect(section).toContainText(text);
    }
    const link = section.locator("a").first();
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toContainText("crm.example");
    await page.context().route("https://crm.example/**", route => route.fulfill({ body: "Example" }));
    const opened = page.waitForEvent("popup");
    await link.focus();
    await page.keyboard.press("Enter");
    const popup = await opened;
    await expect(popup).toHaveURL("https://crm.example/C-012");
    await popup.close();
    await page.locator("[data-task-pane-close]").click();
    await page.locator('[data-triage-open-task="' + plain.id + '"]').click();
    await expect(page.locator(".prood-task-pane .prood-pane-description")).toBeVisible();
    await expect(section).toHaveCount(0);
    const list = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list";
    await page.goto(list);
    await page.click("[data-list-tool=filter]");
    await page.click("[data-filter-add]");
    await page.click("[data-filter-choice=source]");
    const crm = "app_" + "1".repeat(26);
    await page.selectOption("[data-task-filter=source]", crm);
    await page.click("[data-list-apply]");
    await expect(page).toHaveURL(new RegExp("source=" + crm));
    await page.reload();
    await expect(page.locator("[data-task-row]")).toHaveAttribute("data-task-row", task.id);
    const views = server.baseURL + "/api/v1/projects/" + project.id + "/views";
    const saved = await page.request.post(views, {data: {
      name: "CRM", viewKind: "list", filters: {source: crm}, layout: {groupBy: "sourcePurpose"},
    }});
    expect(saved.ok()).toBeTruthy();
    expect(await (await page.request.get(views)).text()).toContain('"source":"' + crm + '"');
    await page.goto(list + "&source=human");
    await expect(page.locator("[data-task-row]")).toHaveAttribute("data-task-row", plain.id);
    await page.goto(list.replace("view=list", "view=board") + "&source=purpose:review");
    await page.selectOption("[data-board-group-by]", "sourceApp", {timeout: 6000});
    await expect(page.locator("[data-board-card]")).toHaveCount(1);
    await expect(page.getByText("CRM / LMS", {exact: true}).first()).toBeVisible();
    await page.locator("[data-search-trigger], [data-open-search]").first().click({timeout: 5000});
    await page.fill("[data-search-input]", "Review materials");
    await expect(page.locator("[data-search-result-id=" + task.id + "]")).toBeVisible();
    await page.locator("details:has([data-search-source]) summary").click({timeout: 5000});
    await page.selectOption("[data-search-source]", crm, {timeout: 5000});
    await page.selectOption("[data-search-group]", "sourceType");
    await expect(page.locator("[data-search-results]")).toContainText("course");
    await page.locator("[data-search-input]").press("ArrowDown");
    await expect(page.locator("[data-search-select=" + task.id + "]")).toHaveAttribute("aria-current", "true");
    await page.click("[data-search-close]");
    const csv = server.baseURL + "/api/v1/projects/" + project.id + "/csv-exports";
    const started = await page.request.post(csv, {data: {format: "csv"}});
    expect(started.ok()).toBeTruthy();
    const {exportJob, downloadToken} = await started.json();
    const job = csv + "/" + exportJob.id;
    const generated = await page.request.post(job + "/generate", {data: {
      downloadToken, sourceColumns: ["appName", "recordLabel", "url"],
    }});
    expect(generated.ok()).toBeTruthy();
    const payload = await (await page.request.post(job + "/download", {data: {downloadToken}})).text();
    expect(payload).toContain("source.recordLabel");
    expect(payload).toContain("'=<img");
    expect(payload).toContain("https://crm.example/C-012");
    await inviteUser(server, jar, ws.id, VIEWER_EMAIL, "viewer");
    const secret = await createProject(server, jar, ws.id, "Restricted", "private");
    const hidden = await createTask(server, jar, secret.id, {title: "Internal only"});
    await server.db.kysely.insertInto("task_source_links").values({
      task_id: hidden.id, app_id: crm, record_type: "course", record_id: "C-013", purpose: "review",
      record_label: null, url: "https://crm.example/C-013", source_state: "resolved", source_version: 2,
    }).execute();
    expect((await api(server.baseURL, base + "/portfolios", {jar, method: "POST",
      json: {name: "Sources", projectIds: [project.id, secret.id]}})).status).toBe(201);
    // Reproduce a sidebar press before the initial project list is available.
    let releaseProjects!: () => void;
    const projectsReady = new Promise<void>(resolve => { releaseProjects = resolve; });
    const projectList = server.baseURL + base + "/projects";
    await page.route(projectList, async route => {
      await projectsReady;
      await route.continue();
    }, { times: 1 });
    // Opening the app summary while the ordinary rollup is in flight must survive its redraw.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/portfolios/*/rollup*", async route => {
      await gate;
      await route.continue();
    });
    try {
      // Confirm the list is actually in flight before pressing the navigation button.
      await Promise.all([page.waitForRequest(projectList), page.reload()]);
      // Force a shell refresh while the native portfolio click is still in flight.
      const portfolios = page.locator('[data-nav-view="portfolios"]');
      await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
      await portfolios.hover();
      await page.mouse.down();
      await page.locator("[data-sidebar-toggle]").evaluate(button => (button as HTMLElement).click());
      await page.mouse.up();
      releaseProjects();
      await expect(page.locator(".prood-workspace-layout")).toHaveAttribute("data-sidebar-collapsed", "true");
      await expect(portfolios).toHaveAttribute("aria-current", "page");
      await page.click("[data-source-summary] summary");
    } finally { releaseProjects(); release(); }
    await expect(page.getByTestId("portfolio-rollup-table")).toBeVisible();
    await expect(page.locator("[data-source-summary]")).toHaveJSProperty("open", true);
    const counts = page.locator("[data-source-count=pending]");
    await expect(counts).toHaveText(["1", "1"]);
    await expect(page.locator("[data-source-count=active]")).toHaveText(["1", "0"]);
    await counts.first().click();
    await expect(page.locator("[data-source-summary] li")).toHaveText([task.title]);
    const viewer = await browser.newPage();
    try {
      await viewer.goto(server.baseURL);
      await viewer.fill('input[name="email"]', VIEWER_EMAIL);
      await viewer.fill('input[name="password"]', USER_PASSWORD);
      await viewer.click('[data-login-form] button[type="submit"]');
      await viewer.click('[data-nav-view="portfolios"]');
      await viewer.click("[data-source-summary] summary");
      await expect(viewer.locator("[data-source-count=active]")).toHaveText(["0", "0"]);
      await viewer.locator("[data-source-count=pending]").first().click();
      await expect(viewer.locator("[data-source-summary] li")).toHaveText([task.title]);
    } finally { await viewer.close(); }
  } finally { await server.close(); }
});

test("workspace admin can requeue stopped task notifications without changing event IDs", async ({page}) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Notifications", "notify-" + Date.now());
    const project = await createProject(server, jar, ws.id, "CRM", "workspace");
    const task = await createTask(server, jar, project.id, {title: "Follow up"});
    const db = server.db.kysely;
    const owner = await db.selectFrom("users").select("id").where("email", "=", ADMIN_EMAIL).executeTakeFirstOrThrow();
    const app = "app_" + "3".repeat(26);
    await db.insertInto("business_apps").values({id: app, workspace_id: ws.id, display_name: "CRM",
      owner_id: owner.id, origin: "https://crm.example", status: "active", version: 1,
      project_ids_json: JSON.stringify([project.id]), operations_json: JSON.stringify(["task.read", "task.notify"])}).execute();
    await db.insertInto("task_source_links").values({task_id: task.id, app_id: app, record_type: "deal", record_id: "D-1",
      purpose: "review", record_label: null, url: "https://crm.example/D-1", source_state: "open", source_version: 0}).execute();
    await db.updateTable("tasks").set({version: task.version + 1, completed_at: new Date().toISOString()})
      .where("id", "=", task.id).execute();
    const event = await db.updateTable("task_deliveries").set({status: "failed", attempts: 8})
      .where("app_id", "=", app).returning("id").executeTakeFirstOrThrow();
    await page.goto(server.baseURL);
    await page.fill('input[name="email"]', ADMIN_EMAIL);
    await page.fill('input[name="password"]', ADMIN_PASSWORD);
    await page.click('[data-login-form] button[type="submit"]');
    await page.click('[data-nav-view="settings"]');
    await page.click('[data-settings-category="business-apps"]');
    const retry = page.getByRole("button", {name: /Retry deliveries|再送する/});
    await retry.click();
    await expect(retry).toHaveCount(2);
    await retry.last().click();
    await expect.poll(async () => db.selectFrom("task_deliveries").select(["status", "attempts"])
      .where("id", "=", event.id).executeTakeFirst()).toEqual({status: "pending", attempts: 0});
    await expect(retry).toHaveCount(0);
  } finally { await server.close(); }
});
