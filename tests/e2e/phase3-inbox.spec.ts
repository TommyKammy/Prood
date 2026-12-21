import { expect, test } from "@playwright/test";
import type { InboxListResponse } from "@prood/contracts";
import {
  MEMBER_EMAIL,
  USER_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
  toggleSidebarTheme,
} from "./helpers.js";

test("Inbox preserves unread state across archive, reload and restore and synchronizes Home and the sidebar", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const admin = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, admin, "Inbox", "inbox");
    const project = await createProject(server, admin, ws.id, "Launch");
    const member = await inviteUser(server, admin, ws.id, MEMBER_EMAIL, "member");
    for (const title of ["Review design", "公開前にモバイル表示の最終確認をお願いします"]) {
      const task = await createTask(server, admin, project.id, { title });
      const comment = await api(server.baseURL, `/api/v1/tasks/${task.id}/comments`, {
        method: "POST", jar: admin, json: { body: `Please check @${MEMBER_EMAIL}` },
      });
      expect(comment.status).toBe(201);
    }
    const list = async (archived = false) => {
      const result = await api<InboxListResponse>(
        server.baseURL, `/api/v1/workspaces/${ws.id}/inbox${archived ? "?archived=true" : ""}`, { jar: member },
      );
      expect(result.status).toBe(200);
      return result.data;
    };
    const initial = await list();
    expect(initial.unreadCount).toBe(2);
    const id = initial.items.find(row => row.title.includes("Review design"))!.id;

    await page.goto(server.baseURL);
    await page.locator('input[name="email"]').fill(MEMBER_EMAIL);
    await page.locator('input[name="password"]').fill(USER_PASSWORD);
    await page.locator('[data-login-form] button[type="submit"]').click();
    await page.locator('[data-nav-view="inbox"]').click();
    const sidebar = page.locator("[data-sidebar-inbox-count]");
    const badge = page.locator("[data-inbox-unread-count]");
    const homeCount = page.locator('[data-workbench-kpi="unread"] .prood-home-kpi-value');
    const row = page.locator(`[data-inbox-item="${id}"]`);
    const items = page.locator("[data-inbox-item]");
    const filter = (name: string) => page.locator(`[data-inbox-filter="${name}"]`);
    await expect(items).toHaveCount(2);
    await expect(sidebar).toHaveText("2");
    await expect(badge).toHaveText("2");
    await row.getByRole("button", { name: "Mark read" }).click();
    await expect(row.locator("[data-inbox-mark-unread]")).toBeFocused();
    await expect(sidebar).toHaveText("1");
    await filter("unread").click();
    await expect(row).toHaveCount(0);
    await filter("all").click();
    await row.getByRole("button", { name: "Mark unread" }).click();
    await expect(sidebar).toHaveText("2");
    await row.locator("[data-inbox-archive]").click();
    await expect(row).toHaveCount(0);
    await expect(sidebar).toHaveText("1");
    await expect(badge).toHaveText("1");
    await page.locator("[data-inbox-read-all]").click();
    await expect(sidebar).toHaveCount(0);
    await expect(badge).toHaveText("0");
    await page.locator('[data-nav-view="home"]').click();
    await expect(homeCount).toHaveText("0");
    await page.reload();
    await page.locator('[data-nav-view="inbox"]').click();
    await filter("archived").click();
    await expect(row).toHaveAttribute("data-inbox-unread", "true");
    await expect(items).toHaveCount(1);
    await expect(page.locator("[data-inbox-read-all]")).toHaveCount(0);
    expect((await list(true)).items[0]).toMatchObject({ id, readAt: null, archivedAt: expect.any(String) });
    await row.locator("[data-inbox-restore]").click();
    await expect(row).toHaveCount(0);
    await expect(sidebar).toHaveText("1");
    await expect(badge).toHaveText("1");
    await page.locator('[data-nav-view="home"]').click();
    await expect(homeCount).toHaveText("1");
    await homeCount.click();
    await expect(row).toHaveAttribute("data-inbox-unread", "true");
    expect((await list(true)).items).toHaveLength(0);

    await toggleSidebarTheme(page);
    await page.locator('[data-nav-view="settings"]').click();
    await page.locator('[data-settings-category="profile"]').click();
    await page.locator("[data-locale-toggle]").click();
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await page.setViewportSize({ width: 375, height: 730 });
    await page.locator('[data-mobile-nav="inbox"]').click();
    await expect(filter("archived")).toHaveText("アーカイブ済み");
    await expect(items).toHaveCount(2);
    await expect(row.locator("h3")).toHaveText("Review design");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await row.getByRole("button", { name: "アーカイブ" }).click();
    await filter("archived").click();
    await row.getByRole("button", { name: "復元" }).click();
    await expect(items).toHaveCount(0);
    await filter("unread").click();
    await row.getByRole("button", { name: "タスクを開く" }).click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue("Review design");
    await expect(sidebar).toHaveCount(0);
    expect((await list()).unreadCount).toBe(0);
  } finally {
    await server.close();
  }
});
