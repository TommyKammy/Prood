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

for (const kind of ["task", "note"] as const) {
  test(`Quick create retries a committed ${kind} after response loss and reload`, async ({ page }) => {
    const server = await startE2EServer();
    try {
      const jar = await bootstrapAdmin(server);
      const ws = await createWorkspace(server, jar, "Quick retry", "quick-retry");
      const project = await createProject(server, jar, ws.id, "Retry");
      await login(page, server.baseURL);
      await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
      const path = kind === "task" ? `projects/${project.id}/tasks` : `workspaces/${ws.id}/notes`;
      const attempts: { key: string; id: string; status: number }[] = [];
      await page.route("**/api/v1/" + path, async route => {
        const req = route.request();
        if (req.method() !== "POST") return route.continue();
        const response = await route.fetch();
        const data = await response.json();
        attempts.push({
          key: req.postDataJSON().idempotencyKey ?? req.headers()["idempotency-key"],
          id: data[kind]?.id, status: response.status(),
        });
        if (attempts.length === 1) return route.abort("connectionreset");
        await route.fulfill({ response });
      });
      const dialog = page.locator(`[data-quick-dialog="${kind}"]`);
      const submit = async () => {
        await expect(page.locator("[data-list-toolbar]")).toBeVisible();
        await openCreate(page, kind);
        await expect(dialog.locator("[data-quick-destination]")).toHaveValue(project.id);
        await dialog.locator("[data-quick-title]").fill("Quick retry");
        await dialog.locator("form").evaluate((form: HTMLFormElement) => {
          form.requestSubmit();
          form.requestSubmit();
        });
      };
      await submit();
      await expect(dialog.getByRole("alert")).toBeVisible();
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.key).toBeTruthy();
      expect(attempts[0]!.id).toBeTruthy();
      expect(attempts[0]!.status).toBe(201);
      await page.reload();
      await submit();
      await expect(dialog).toHaveCount(0);
      expect(attempts[1]).toEqual({ ...attempts[0], status: 200 });
      await submit();
      await expect(dialog).toHaveCount(0);
      expect(attempts).toHaveLength(3);
      expect(attempts[2]!.status).toBe(201);
      expect(attempts[2]!.key).not.toBe(attempts[0]!.key);
      expect(attempts[2]!.id).not.toBe(attempts[0]!.id);
    } finally {
      await server.close();
    }
  });
}

test("#196 refreshes a stale generation without resubmitting or losing the draft", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Generation", "replay-generation");
    const project = await createProject(server, jar, ws.id, "Generation");
    await login(page, server.baseURL);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
    await expect(page.locator("[data-list-toolbar]")).toBeVisible();
    await openCreate(page, "task");
    const dialog = page.locator('[data-quick-dialog="task"]');
    const title = dialog.locator("[data-quick-title]");
    await title.fill("Review before retry");
    const keys: string[] = [];
    const path = "/api/v1/projects/" + project.id + "/tasks";
    page.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith(path)) keys.push(req.postDataJSON().idempotencyKey);
    });
    const next = "b".repeat(32);
    await server.db.kysely.updateTable("replay_policy").set({ generation: next }).where("singleton", "=", 1).execute();
    const refresh = page.waitForResponse(r => r.url().endsWith("/api/v1/replay-policy") && r.ok());
    await dialog.locator("[data-quick-submit]").click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await refresh;
    await expect(title).toHaveValue("Review before retry");
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^p1\./);
    const tasks = () => server.db.kysely.selectFrom("tasks").select("id").where("title", "=", "Review before retry").execute();
    expect(await tasks()).toHaveLength(0);
    await dialog.locator("[data-quick-submit]").click();
    await expect(dialog).toHaveCount(0);
    expect(keys).toHaveLength(2);
    expect(keys[1]?.startsWith("p1." + next + ".")).toBe(true);
    expect(await tasks()).toHaveLength(1);
  } finally {
    await server.close();
  }
});
