import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createWorkspace,
  inviteUser,
  startE2EServer,
} from "./helpers.js";

test("Project header shares project actions across views without overwriting stale edits", async ({ page, browser }) => {
  const server = await startE2EServer();
  const viewer = await browser.newPage();
  try {
    const jar = await bootstrapAdmin(server);
    const workspace = await createWorkspace(server, jar, "UX", "project-header");
    const project = await createProject(server, jar, workspace.id, "Roadmap");
    const icon = await api(server.baseURL, `/api/v1/projects/${project.id}`, {
      method: "PATCH", jar, json: { icon: "rocket" },
    });
    expect(icon.status).toBe(200);
    await inviteUser(server, jar, workspace.id, VIEWER_EMAIL, "viewer");
    const link = `${server.baseURL}/?workspace=${workspace.id}&project=${project.id}`;
    async function signIn(tab: Page, email: string, password: string) {
      await tab.goto(server.baseURL);
      await tab.fill('input[name="email"]', email);
      await tab.fill('input[name="password"]', password);
      await tab.click("[data-login-form] button[type=submit]");
      await expect(tab.locator("[data-sidebar-toggle]")).toBeVisible();
      await tab.goto(link + "&view=list&completion=incomplete");
      await expect(tab.locator("[data-project-header] h1")).toHaveText("Roadmap");
    }
    await signIn(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    await signIn(viewer, VIEWER_EMAIL, USER_PASSWORD);
    await viewer.locator("[data-project-actions]").click();
    await expect(viewer.locator("[data-header-copy]")).toBeVisible();
    await expect(viewer.locator("[data-header-edit], [data-header-status]")).toHaveCount(0);
    await viewer.keyboard.press("Escape");
    await viewer.close();

    await expect(page.locator("[data-project-header-icon] svg")).toBeVisible();
    const star = page.locator("[data-header-favorite]");
    const sidebarStar = page.locator(`[data-project-favorite-toggle="${project.id}"]`);
    await star.click();
    await expect(star).toHaveAttribute("aria-pressed", "true");
    await expect(sidebarStar).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(`[data-favorite-item="${project.id}"]`)).toBeVisible();
    await page.locator('[data-nav-view="board"]').click();
    await expect(star).toHaveAttribute("aria-pressed", "true");
    await sidebarStar.click();
    await expect(star).toHaveAttribute("aria-pressed", "false");

    // Avoid changing the developer's clipboard and verify that no personal filters leak.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { document.body.dataset.link = text; },
      } });
    });
    const actions = page.locator("[data-project-actions]");
    await actions.press("Enter");
    await page.locator("[data-header-copy]").click();
    await expect(page.locator("body")).toHaveAttribute("data-link", link);
    await page.locator("[data-header-edit]").click();
    const dialog = page.locator("[data-project-editor]");
    const name = dialog.locator("#prood-header-name");
    const save = dialog.locator("button[type=submit]");
    await expect(name).toBeFocused();
    await name.fill("Launch");
    await name.dispatchEvent("compositionstart");
    await name.press("Enter");
    await name.dispatchEvent("compositionend");
    await expect(name).toHaveValue("Launch");
    await dialog.locator('[data-project-color="emerald"]').check();
    await dialog.locator("select").selectOption("at_risk");
    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-project-header] h1")).toHaveText("Launch");
    await expect(page.locator("[data-project-id] [data-project-color=emerald]")).toBeVisible();
    await expect(page.locator("[data-project-header] [data-project-status]")).toHaveAttribute("data-project-status", "at_risk");
    await page.reload();
    await expect(page.locator("[data-project-header] h1")).toHaveText("Launch");
    await page.locator('[data-nav-view="timeline"]').click();
    await page.locator("[data-header-status]").click();
    await expect(dialog.locator("select")).toBeFocused();
    await expect(dialog.locator("select")).toHaveValue("at_risk");
    await name.fill("Private draft");
    const changed = await api(server.baseURL, `/api/v1/projects/${project.id}`, {
      method: "PATCH", jar, json: { name: "Newer project" },
    });
    expect(changed.status).toBe(200);
    await save.click();
    await expect(dialog.locator("[role=alert]")).toBeVisible();
    await expect(name).toHaveValue("Private draft");
    await expect(save).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-project-header] h1")).toHaveText("Newer project");
    await actions.click();
    await page.locator("[data-header-settings]").click();
    await expect(page.locator("[data-proj-edit-name]")).toHaveValue("Newer project");
    await expect(page.locator("[data-project-header]")).toHaveCount(0);
  } finally {
    if (!viewer.isClosed()) await viewer.close();
    await server.close();
  }
});
