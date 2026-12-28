import { expect, test } from "@playwright/test";
import type { MeResponse, UserUiPreferencesResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace,
  startE2EServer,
} from "./helpers.js";

test.use({ hasTouch: true, viewport: { width: 375, height: 740 } });

for (const locale of ["ja", "en"] as const) {
  test(`Mobile navigation leaves room for assigned work and preserves the desktop sidebar (${locale})`, async ({ page }) => {
    const server = await startE2EServer();
    try {
      const jar = await bootstrapAdmin(server);
      const me = await api<MeResponse>(server.baseURL, "/api/v1/me", { jar });
      const ws = await createWorkspace(server, jar, "Mobile", "mobile");
      const project = await createProject(server, jar, ws.id, "Design");
      const task = await createTask(server, jar, project.id, {
        title: "リリース前のレビューと動作確認・モバイル対応", assigneeId: me.data.user.id,
      });
      const prefs = { locale, sidebarCollapsed: locale === "ja", sidebarWidth: 304 };
      const path = "/api/v1/me/preferences";
      expect((await api(server.baseURL, path, { jar, method: "PATCH", json: {
        expectedUpdatedAt: (await api<{preferences: {updatedAt: string | null}}>(
          server.baseURL, "/api/v1/me/preferences", { jar: jar },
        )).data.preferences.updatedAt,
        ...prefs,
      } })).status).toBe(200);
      await page.goto(server.baseURL);
      await page.fill('input[name="email"]', ADMIN_EMAIL);
      await page.fill('input[name="password"]', ADMIN_PASSWORD);
      await page.click("[data-login-form] button[type=submit]");
      const menu = page.locator("[data-mobile-menu]");
      const drawer = page.locator("[data-mobile-drawer]");
      await expect(menu).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(drawer).toBeHidden();
      await page.locator('[data-mobile-nav="my-tasks"]').tap();
      const row = page.locator(`[data-my-row="${task.id}"]`);
      await expect(row).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect((await row.boundingBox())!.y).toBeLessThanOrEqual(300);
      await expect(row).toBeInViewport({ ratio: 1 });
      await expect(page.locator('[data-mobile-nav="my-tasks"]')).toHaveAttribute("aria-current", "page");
      await expect(page.locator("[data-mobile-bar] > button")).toHaveCount(6);
      for (const width of [375, 320]) {
        await page.setViewportSize({ width, height: 740 });
        const labels = page.locator(".prood-my-options label");
        await expect(labels).toHaveCount(2);
        expect(await labels.evaluateAll(nodes => nodes.map(node => {
          const text = [...node.childNodes].find(child => child.nodeType === Node.TEXT_NODE)!;
          const range = document.createRange();
          range.selectNodeContents(text);
          return range.getBoundingClientRect().height > 0 ? text.textContent : "";
        }))).toEqual(locale === "ja" ? ["グループ", "並び順"] : ["Group", "Sort"]);
        const tops = await page.locator("[data-mobile-bar] > button").evaluateAll(buttons =>
          buttons.map(button => button.getBoundingClientRect().top));
        expect(new Set(tops).size).toBe(1);
        expect(await page.evaluate(() => {
          const controls = document.querySelectorAll<HTMLElement>(
            "[data-mobile-bar] > button, .prood-workbench-head button, .prood-my-list :is(button, select)",
          );
          return document.documentElement.scrollWidth <= window.innerWidth && [...controls].every(control => {
            const box = control.getBoundingClientRect();
            return box.left >= 0 && box.right <= innerWidth && box.width > 0 && box.height > 0;
          });
        })).toBe(true);
      }

      // A breakpoint change should replace navigation only, leaving the editor intact.
      await row.locator(".prood-my-edit").tap();
      const title = page.locator('[data-my-action="title"]');
      await title.fill("Draft");
      await expect(page.locator(".prood-my-editor")).toBeInViewport({ ratio: 1 });
      expect(await page.locator(".prood-my-editor").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.setViewportSize({ width: 1024, height: 740 });
      await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
      await expect(title).toBeFocused();
      await page.setViewportSize({ width: 320, height: 740 });
      await expect(menu).toBeVisible();
      await expect(title).toHaveValue("Draft");
      await page.locator('[data-my-action="cancel"]').tap();

      await menu.tap();
      await expect(drawer).toBeVisible();
      await expect(menu).toHaveAttribute("aria-expanded", "true");
      const close = drawer.locator("[data-mobile-close]");
      await expect(close).toBeFocused();
      // An unread count update replaces only the sidebar, including the open drawer.
      const projectButton = drawer.locator(`[data-project-id="${project.id}"]`);
      const replaced = await projectButton.evaluate((button, workspaceId) => {
        button.focus();
        window.dispatchEvent(new CustomEvent("prood:inbox-unread", { detail: { workspaceId, count: 7 } }));
        return !button.isConnected;
      }, ws.id);
      expect(replaced).toBe(true);
      await expect(drawer).toBeVisible();
      await expect(menu).toHaveAttribute("aria-expanded", "true");
      await expect(projectButton).toBeFocused();
      await close.tap();
      await expect(menu).toBeFocused();
      await menu.press("Enter");
      await expect(drawer).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");
      await menu.tap();
      await page.touchscreen.tap(314, 100);
      await expect(menu).toBeFocused();
      await menu.tap();
      await drawer.locator(`[data-project-id="${project.id}"]`).tap();
      await expect(drawer).toBeHidden();
      await expect(page.locator("[data-project-header] h1")).toHaveText("Design");
      await menu.tap();
      await expect(drawer).toBeVisible();
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
      await expect(page.locator("aside.prood-sidebar")).toHaveAttribute("data-sidebar-collapsed", String(prefs.sidebarCollapsed));
      await expect(page.locator("aside.prood-sidebar")).toHaveAttribute("data-sidebar-width", "304");
      expect((await api<UserUiPreferencesResponse>(server.baseURL, path, { jar })).data.preferences).toMatchObject(prefs);
      await page.setViewportSize({ width: 375, height: 740 });
      await expect(menu).toBeVisible();
      await expect(drawer).toBeHidden();
    } finally {
      await server.close();
    }
  });
}
