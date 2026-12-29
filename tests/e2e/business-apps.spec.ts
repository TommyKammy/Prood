import { expect, test } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, bootstrapAdmin, createProject, createWorkspace, startE2EServer } from "./helpers.js";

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
