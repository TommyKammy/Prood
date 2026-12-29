import { expect, test } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace, startE2EServer } from "./helpers.js";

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
    await dialog.getByLabel(/task.read/).check();
    await dialog.locator("[type=submit]").click();
    await expect(card).toContainText("task.read");
    expect(await current()).toMatchObject({ operations: ["task.read"], projectIds: [project.id], version: 2 });
    await edit();
    await expect(dialog.getByLabel(/task.read/)).toBeChecked();
    await dialog.getByLabel(/task.read/).uncheck();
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

test("source records are readable before triage and in task detail without interpreting labels as HTML", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Sources", "sources-" + Date.now());
    const base = "/api/v1/workspaces/" + ws.id;
    const settings = await api<{ settings: { updatedAt: string } }>(server.baseURL, base + "/settings", { jar });
    expect((await api(server.baseURL, base + "/settings", { jar, method: "PATCH",
      json: { expectedUpdatedAt: settings.data.settings.updatedAt, devProjectsEnabled: true } })).status).toBe(200);
    const project = await createProject(server, jar, ws.id, "Review");
    expect((await api(server.baseURL, "/api/v1/projects/" + project.id + "/dev-settings/enable",
      { jar, method: "POST", json: { prefix: "REV" } })).status).toBe(200);
    const task = await createTask(server, jar, project.id, { title: "Review materials", triageState: "pending" });
    const plain = await createTask(server, jar, project.id, { title: "No references", triageState: "pending" });
    const label = "<img src=x onerror=alert(1)>" + "長".repeat(68);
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
  } finally { await server.close(); }
});
