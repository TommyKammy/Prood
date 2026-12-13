import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, NoteResponse, TaskResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createWorkspace,
  getTask,
  inviteUser,
  startE2EServer,
  todayIso,
} from "./helpers.js";

async function login(page: Page, baseURL: string, email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  await page.goto(baseURL);
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

async function openCreate(page: Page, kind: "task" | "project" | "note") {
  await page.locator("[data-quick-create]").click();
  await page.locator(`[data-quick-kind="${kind}"]`).click();
}

test("Quick create preserves context, respects IME and commits one assigned task to the selected project", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const me = await api<MeResponse>(server.baseURL, "/api/v1/me", { jar });
    const ws = await createWorkspace(server, jar, "Quick tasks", "quick-tasks");
    const first = await createProject(server, jar, ws.id, "Planning");
    const second = await createProject(server, jar, ws.id, "Development");
    await login(page, server.baseURL);
    await page.locator(`[data-project-id="${first.id}"]`).click();
    await expect(page.locator("[data-list-toolbar]")).toBeVisible();

    const dialog = page.locator('[data-quick-dialog="task"]');
    const title = dialog.locator("[data-quick-title]");
    const destination = dialog.locator("[data-quick-destination]");
    const posts: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/tasks")) posts.push(request.url());
    });
    await openCreate(page, "task");
    await expect(title).toBeFocused();
    await expect(destination).toHaveValue(first.id);
    await expect(dialog.locator("#quick-due")).toHaveValue("");
    await expect(dialog.locator("[data-quick-self]")).not.toBeChecked();
    await title.fill("Discarded");
    // A project created in another session replaces the sidebar, including the modal opener.
    const other = await createProject(server, jar, ws.id, "Release");
    await expect(page.locator(`[data-project-id="${other.id}"]`)).toBeAttached();
    await expect(title).toHaveValue("Discarded");
    await expect(title).toBeFocused();
    await title.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-quick-create]")).toBeFocused();

    await page.locator('[data-nav-view="home"]').click();
    await page.locator("[data-home-create-task]").click();
    const today = await page.locator('[data-workbench-view="home"] time').getAttribute("datetime");
    await expect(title).toHaveValue("");
    await expect(dialog.locator("[data-quick-self]")).toBeChecked();
    await expect(dialog.locator("#quick-due")).toHaveValue(today!);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-home-create-task]")).toBeFocused();
    await page.locator("[data-sidebar-toggle]").click();
    await openCreate(page, "task");
    await destination.selectOption(second.id);
    const dueOn = todayIso(2);
    await dialog.locator("#quick-due").fill(dueOn);
    await dialog.locator("[data-quick-self]").check();
    await title.fill("  設計を確認  ");
    await title.dispatchEvent("compositionstart");
    await title.press("Enter");
    await title.dispatchEvent("compositionend");
    await expect(title).toBeEnabled();
    expect(posts).toHaveLength(0);

    const path = `/api/v1/projects/${second.id}/tasks`;
    let release!: () => void;
    const resume = new Promise<void>(resolve => { release = resolve; });
    await page.route("**" + path, async route => {
      if (route.request().method() === "POST") await resume;
      await route.continue();
    });
    const saved = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith(path));
    try {
      await title.press("Enter");
      await expect(dialog.locator("[data-quick-submit]")).toBeDisabled();
      await dialog.locator("form").dispatchEvent("submit");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
    } finally {
      release();
    }
    const response = await saved;
    expect(response.status()).toBe(201);
    const { task } = await response.json() as TaskResponse;
    expect((await getTask(server, jar, task.id)).task).toMatchObject({
      title: "設計を確認",
      projectId: second.id,
      assigneeId: me.data.user.id,
      dueOn,
    });
    await expect(page.locator('[data-workbench-view="home"]')).toBeVisible();
    await page.locator('[data-quick-success="task"]').getByRole("button", { name: "Open" }).click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue("設計を確認");
    await expect(page.locator("[data-sidebar-toggle]")).toHaveAttribute("aria-expanded", "false");
    expect(posts).toEqual([server.baseURL + path]);
  } finally {
    await server.close();
  }
});

test("Quick create offers permitted destinations only and opens the newly saved workspace note", async ({ page, browser }) => {
  const server = await startE2EServer();
  const viewer = await browser.newPage();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Quick notes", "quick-notes");
    await login(page, server.baseURL);
    await openCreate(page, "project");
    await expect(page.locator("[data-new-project-name]")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-quick-create]")).toBeFocused();
    await expect(page.locator('[data-quick-kind="task"]')).toHaveCount(0);

    const project = await createProject(server, jar, ws.id, "Work");
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
    await expect(page.locator("[data-list-toolbar]")).toBeVisible();
    await page.setViewportSize({ width: 375, height: 680 });
    await openCreate(page, "note");
    const dialog = page.locator('[data-quick-dialog="note"]');
    const destination = dialog.locator("[data-quick-destination]");
    await expect(destination).toHaveValue(project.id);
    await destination.selectOption({ value: "" });
    await dialog.locator("[data-quick-title]").fill("Workspace handbook");
    await expect(dialog.locator("[data-quick-submit]")).toBeInViewport({ ratio: 1 });
    const saved = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith(`/workspaces/${ws.id}/notes`));
    await dialog.locator("[data-quick-submit]").click();
    const response = await saved;
    expect(response.status()).toBe(201);
    const { note } = await response.json() as NoteResponse;
    expect(note).toMatchObject({ title: "Workspace handbook", projectId: null });
    await page.locator('[data-quick-success="note"]').getByRole("button", { name: "Open" }).click();
    await expect(page.locator("[data-knowledge-editor]")).toBeVisible();
    await expect(page.locator(`[data-knowledge-note-id="${note.id}"]`)).toHaveAttribute("aria-current", "page");
    await page.goBack();
    await expect(page.locator("[data-list-toolbar]")).toBeVisible();
    await expect(page).toHaveURL(new RegExp("project=" + project.id));
    await page.goForward();
    await expect(page).not.toHaveURL(/project=/);
    await expect(page.locator(`[data-knowledge-note-id="${note.id}"]`)).toHaveAttribute("aria-current", "page");

    await inviteUser(server, jar, ws.id, VIEWER_EMAIL, "viewer");
    await login(viewer, server.baseURL, VIEWER_EMAIL, USER_PASSWORD);
    await viewer.locator('[data-nav-view="home"]').click();
    await expect(viewer.locator("[data-workbench-kpi]")).toHaveCount(4);
    await expect(viewer.locator("[data-quick-create], [data-home-create-task], [data-toggle-new-project]")).toHaveCount(0);
  } finally {
    await viewer.close();
    await server.close();
  }
});
