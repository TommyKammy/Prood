import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  getTask,
  startE2EServer,
  type E2EServer,
} from "./helpers.js";

async function setup(page: Page, server: E2EServer) {
  const jar = await bootstrapAdmin(server);
  const workspace = await createWorkspace(server, jar, "Task detail", "task-detail-e2e");
  const project = await createProject(server, jar, workspace.id, "Overlay Project");
  const first = await createTask(server, jar, project.id, { title: "First task" });
  const second = await createTask(server, jar, project.id, { title: "Second task" });
  await page.goto(server.baseURL);
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
  await page.goto(`${server.baseURL}/?workspace=${workspace.id}&project=${project.id}&view=list`);
  const row = (id: string) => page.locator(`[data-task-row="${id}"]`);
  await expect(row(first.id)).toBeVisible();
  return { first, second, jar, project, row, workspace };
}

async function center(locator: Locator) {
  // The initial list refresh can replace a visible row between lookup and measurement.
  let box: Awaited<ReturnType<Locator["boundingBox"]>>;
  await expect.poll(async () => {
    box = await locator.boundingBox();
    return box;
  }, { message: `Waiting for bounds of ${locator}` }).not.toBeNull();
  return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
}

async function holdFailedMutation(page: Page, path: string, method: "POST" | "DELETE") {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const url = (target: URL) => target.pathname === path;
  await page.route(url, async route => {
    if (route.request().method() !== method) return route.continue();
    await gate;
    return route.fulfill({ status: 500, json: { code: "INTERNAL", messageKey: "error.generic" } });
  });
  const started = page.waitForRequest(request => request.method() === method && url(new URL(request.url())));
  return { started, release };
}

test("the task overlay captures focus and backdrop clicks without activating the list", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, second, row } = await setup(page, server);
    const opener = row(first.id).locator("[data-inline-edit-title]");
    const behind = await center(row(second.id).locator("[data-inline-edit-title]"));
    const pane = page.locator("[data-task-pane]");
    const heading = pane.locator("[data-task-pane-heading]");
    const backdrop = page.locator("[data-task-pane-backdrop]");
    const title = pane.locator("[data-task-pane-title]");
    const menuButton = pane.locator("[data-task-pane-more]");
    const menu = pane.locator("[data-task-pane-more-menu]");
    const position = pane.locator("[data-task-pane-position]");
    await opener.click();
    await expect(title).toHaveValue(first.title);
    await expect(heading).toBeFocused();
    await expect(position).toHaveText("1 / 2");
    await expect(pane.locator('[data-task-pane-step="-1"]')).toBeDisabled();
    for (const key of ["Tab", "Shift+Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      expect(await pane.evaluate(el => el.contains(document.activeElement))).toBe(true);
    }

    await menuButton.click();
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(menuButton).toBeFocused();
    await menuButton.click();
    await expect(backdrop).toBeVisible();
    expect(await backdrop.evaluate((el, point) => document.elementFromPoint(point.x, point.y) === el, behind)).toBe(true);
    await page.mouse.click(behind.x, behind.y);
    await expect(menu).toBeHidden();
    await expect(title).toHaveValue(first.title);

    const inside = await center(heading);
    await page.mouse.move(inside.x, inside.y);
    await page.mouse.down();
    await page.mouse.move(behind.x, behind.y);
    await page.mouse.up();
    await expect(title).toHaveValue(first.title);
    await page.mouse.move(behind.x, behind.y);
    await page.mouse.down();
    await page.mouse.move(inside.x, inside.y);
    await page.mouse.up();
    await expect(title).toHaveValue(first.title);

    await title.dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await expect(title).toHaveValue(first.title);
    await page.mouse.click(behind.x, behind.y);
    await expect(pane).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]task=/);
    await expect.poll(() => row(first.id).evaluate(el => el.contains(document.activeElement))).toBe(true);

    await opener.click();
    await pane.locator('[data-task-pane-step="1"]').click();
    await expect(title).toHaveValue(second.title);
    await expect(position).toHaveText("2 / 2");
    await expect(pane.locator('[data-task-pane-step="1"]')).toBeDisabled();
    await pane.locator('[data-task-pane-step="-1"]').click();
    await expect(title).toHaveValue(first.title);
    await page.keyboard.press("Escape");
    await expect(pane).toHaveCount(0);
  } finally {
    await server.close();
  }
});

test("close, Escape, backdrop and task navigation share the recovery dialog only after a failed autosave", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, second, jar, row } = await setup(page, server);
    const pane = page.locator("[data-task-pane]");
    const title = pane.locator("[data-task-pane-title]");
    const leave = page.locator("[data-task-pane-leave-dialog]");
    const stay = leave.locator("[data-task-pane-leave-continue]");
    const save = leave.locator("[data-task-pane-leave-save]");
    const discard = leave.locator("[data-task-pane-leave-discard]");
    const behind = await center(row(second.id).locator("[data-inline-edit-title]"));
    await row(first.id).locator("[data-inline-edit-title]").click();
    await expect(title).toHaveValue(first.title);
    const endpoint = `**/api/v1/tasks/${first.id}`;
    await page.route(endpoint, route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } })
      : route.continue());
    await title.fill("Unsaved task title");
    await expect(pane.locator("[data-task-pane-save]")).toBeVisible();
    await page.unroute(endpoint);
    const dismissals = [
      () => pane.locator("[data-task-pane-close]").click(),
      () => page.keyboard.press("Escape"),
      () => page.mouse.click(behind.x, behind.y),
      () => pane.locator('[data-task-pane-step="1"]').click(),
    ];
    for (const dismiss of dismissals) {
      await dismiss();
      await expect(leave).toBeVisible();
      await expect(stay).toBeFocused();
      await expect(title).toHaveValue("Unsaved task title");
      await stay.click();
      await expect(leave).toBeHidden();
      await expect(title).toHaveValue("Unsaved task title");
      await expect(page).toHaveURL(new RegExp(`[?&]task=${first.id}`));
    }

    let finishPatch!: () => void;
    const pendingPatch = new Promise<void>(resolve => { finishPatch = resolve; });
    let attempts = 0;
    await page.route(endpoint, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      attempts++;
      if (attempts > 1) return route.continue();
      await pendingPatch;
      return route.fulfill({ status: 500, json: { code: "INTERNAL", messageKey: "error.generic" } });
    });
    await pane.locator("[data-pane-group=fields] > summary").click();
    const start = pane.locator("[data-task-pane-start]");
    const due = pane.locator("[data-task-pane-due]");
    await start.fill("2027-03-20");
    await due.fill("2027-03-19");
    await expect(pane.locator("[data-task-pane-save]")).toBeVisible();
    await pane.locator("[data-task-pane-close]").click();
    await save.click();
    await expect(save).toBeEnabled();
    await expect(leave.locator("[data-task-pane-leave-error]")).toContainText(/\S/);
    await expect(start).toHaveValue("2027-03-20");
    await expect(due).toHaveValue("2027-03-19");
    expect(attempts).toBe(0);
    await stay.click();
    await start.fill("");
    await due.fill("");
    await title.fill("Unsaved task title");
    await pane.locator("[data-task-pane-close]").click();
    try {
      await expect.poll(() => attempts).toBe(1);
      await expect(leave).toHaveCount(0);
      await expect(pane.locator("[data-task-pane-save]")).toBeHidden();
      await expect(title).toHaveValue("Unsaved task title");
      await expect(page).toHaveURL(new RegExp(`[?&]task=${first.id}`));
    } finally {
      finishPatch();
    }
    await expect(pane.locator("[data-task-pane-save]")).toBeVisible();
    await expect(pane.locator("[data-task-pane-banners] [role=alert]")).toBeVisible();
    await expect(title).toHaveValue("Unsaved task title");
    expect((await getTask(server, jar, first.id)).task?.title).toBe(first.title);
    await pane.locator('[data-task-pane-step="1"]').click();
    await save.click();
    await expect(leave).toBeHidden();
    await expect(title).toHaveValue(second.title);
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Unsaved task title");
    expect(attempts).toBe(2);

    await title.fill("");
    await expect(pane.locator("[data-task-pane-save]")).toBeVisible();
    await pane.locator("[data-task-pane-close]").click();
    await discard.click();
    await expect(pane).toHaveCount(0);
    expect((await getTask(server, jar, second.id)).task?.title).toBe(second.title);
  } finally {
    await server.close();
  }
});

test("saving task fields retains a chosen comment draft without posting it", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, second, jar, row } = await setup(page, server);
    const pane = page.locator("[data-task-pane]");
    const title = pane.locator("[data-task-pane-title]");
    const composer = pane.locator("timeline-kit textarea");
    const leave = page.locator("[data-task-pane-leave-dialog]");
    const keep = leave.locator("[data-task-pane-leave-keep-comment]");
    const open = (id: string) => row(id).locator("[data-list-open-task]").click();
    const draft = "Unsent comment with **formatting**";
    await open(first.id);
    await expect(title).toHaveValue(first.title);
    await title.fill("Saved title");
    await pane.locator("[data-comment-mode=markdown]").click();
    await composer.fill(draft);
    await pane.locator("[data-task-pane-close]").click();
    await expect(leave.locator("[data-task-pane-leave-save]")).toHaveCount(0);
    await keep.click();
    await expect(pane).toHaveCount(0);
    expect((await getTask(server, jar, first.id)).task?.title).toBe("Saved title");
    const comments = await api<{ comments: { body: string }[] }>(
      server.baseURL, `/api/v1/tasks/${first.id}/comments`, { jar },
    );
    expect(comments.status).toBe(200);
    expect(comments.data.comments).toEqual([]);

    await open(second.id);
    await expect(title).toHaveValue(second.title);
    await expect(composer).toHaveValue("");
    await pane.locator("[data-task-pane-close]").click();
    await open(first.id);
    await expect(title).toHaveValue("Saved title");
    await expect(composer).toHaveValue(draft);
    await page.keyboard.press("Escape");
    await expect(leave.locator("[data-task-pane-leave-continue]")).toBeFocused();
    await keep.click();
    await expect(pane).toHaveCount(0);
    await open(first.id);
    await expect(composer).toHaveValue(draft);
    await pane.locator("[data-task-pane-close]").click();
    await leave.locator("[data-task-pane-leave-discard]").click();
    await expect(pane).toHaveCount(0);
    await open(first.id);
    await expect(composer).toHaveValue("");
  } finally {
    await server.close();
  }
});

test("a pending attachment upload keeps task details open and its failure visible", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, second, row } = await setup(page, server);
    const behind = await center(row(second.id).locator("[data-inline-edit-title]"));
    const pane = page.locator("[data-task-pane]");
    const title = pane.locator("[data-task-pane-title]");
    const file = pane.locator("[data-task-pane-attachment-input]");
    const attachmentError = pane.locator("[data-task-pane-attachment-error]");
    const busy = pane.locator("[data-task-pane-banners]");
    const next = pane.locator('[data-task-pane-step="1"]');
    const taskUrl = new RegExp(`[?&]task=${first.id}`);
    await row(first.id).locator("[data-list-open-task]").click();
    await expect(title).toHaveValue(first.title);
    await expect(next).toBeEnabled();
    await pane.locator("[data-pane-group=related] > summary").click();

    const upload = await holdFailedMutation(page, "/api/v1/attachments", "POST");
    try {
      await file.setInputFiles({
        name: "pending.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Attachment awaiting its response"),
      });
      await upload.started;
      await expect(file).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(title).toHaveValue(first.title);
      await expect(page).toHaveURL(taskUrl);
      await expect(busy).toContainText("Finish the action in progress before leaving this task.");
      expect(await page.evaluate(({ x, y }) =>
        document.elementFromPoint(x, y)?.hasAttribute("data-task-pane-backdrop"), behind)).toBe(true);
      await page.mouse.click(behind.x, behind.y);
      await expect(title).toHaveValue(first.title);
      await expect(page).toHaveURL(taskUrl);
      if (await next.isEnabled()) await next.click();
      await expect(title).toHaveValue(first.title);
      await expect(page).toHaveURL(taskUrl);
      await expect(page.locator("[data-task-pane-leave-dialog]")).toHaveCount(0);
      await expect(attachmentError).toHaveCount(0);
    } finally {
      upload.release();
    }
    await expect(attachmentError).toHaveText("Attachment request failed.");
    await expect(attachmentError).toBeVisible();
    await expect(busy).not.toContainText("Finish the action in progress before leaving this task.");
    await expect(file).toBeEnabled();
    await expect(next).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(pane).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&]task=/);
  } finally {
    await server.close();
  }
});

test("a delete conflict requires a reload and fresh confirmation", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, row } = await setup(page, server);
    const pane = page.locator("[data-task-pane]");
    const confirm = pane.locator("[data-task-pane-delete-confirm]");
    const versions: Array<string | null> = [];
    await page.route(url => url.pathname === `/api/v1/tasks/${first.id}`, async route => {
      if (route.request().method() !== "DELETE") return route.continue();
      versions.push(new URL(route.request().url()).searchParams.get("expectedVersion"));
      await route.fulfill({ status: 409, json: {
        contractVersion: 1,
        error: { code: "VERSION_CONFLICT", messageKey: "error.versionConflict", currentVersion: first.version + 1 },
      } });
    });
    await row(first.id).locator("[data-list-open-task]").click();
    const arm = async () => {
      await pane.locator("[data-task-pane-more]").click();
      await pane.locator("[data-task-pane-more-delete]").click();
    };
    await arm();
    await confirm.click();
    await expect(pane.locator("[data-task-pane-conflict]")).toContainText(`current version ${first.version + 1}`);
    await expect(confirm).toHaveCount(0);
    await expect(pane.locator("[data-task-pane-delete]")).toBeDisabled();
    await pane.locator("[data-task-pane-reload-latest]").click();
    await expect(pane.locator("[data-task-pane-conflict]")).toHaveCount(0);
    await arm();
    await expect(confirm).toBeEnabled();
    expect(versions).toEqual([String(first.version)]);
  } finally {
    await server.close();
  }
});

test("a task delete in flight blocks closing and leaves its error in the pane", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, jar, row } = await setup(page, server);
    const pane = page.locator("[data-task-pane]");
    const title = pane.locator("[data-task-pane-title]");
    const close = pane.locator("[data-task-pane-close]");
    const confirm = pane.locator("[data-task-pane-delete-confirm]");
    const banners = pane.locator("[data-task-pane-banners]");
    await row(first.id).locator("[data-list-open-task]").click();
    await pane.locator("[data-task-pane-more]").click();
    await pane.locator("[data-task-pane-more-delete]").click();
    await expect(confirm).toBeEnabled();

    const deletion = await holdFailedMutation(page, `/api/v1/tasks/${first.id}`, "DELETE");
    try {
      await confirm.click();
      await deletion.started;
      await expect(confirm).toBeDisabled();
      if (await close.isEnabled()) await close.click();
      await page.keyboard.press("Escape");
      await expect(banners).toContainText("Finish the action in progress before leaving this task.");
      await expect(title).toHaveValue(first.title);
      await expect(page).toHaveURL(new RegExp(`[?&]task=${first.id}`));
    } finally {
      deletion.release();
    }
    await expect(banners.locator("[role=alert]")).toContainText(
      "Unable to delete this task.",
    );
    await expect(banners).not.toContainText("Finish the action in progress before leaving this task.");
    expect((await getTask(server, jar, first.id)).task?.title).toBe(first.title);
    await close.click();
    await expect(pane).toHaveCount(0);
  } finally {
    await server.close();
  }
});

test("moving a task to another project keeps an unsent comment until the draft is resolved", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { first, jar, project, row, workspace } = await setup(page, server);
    const destination = await createProject(server, jar, workspace.id, "Move destination");
    await page.reload();
    const pane = page.locator("[data-task-pane]");
    const composer = pane.locator("timeline-kit textarea");
    const moveTo = pane.locator("[data-task-pane-move-project]");
    const move = pane.locator("[data-task-pane-move-submit]");
    const draft = "Keep this unsent comment in the current project";
    const movePath = `/api/v1/tasks/${first.id}/move`;
    let moves = 0;
    await page.route(url => url.pathname === movePath, route => {
      if (route.request().method() === "POST") moves++;
      return route.continue();
    });
    await row(first.id).locator("[data-list-open-task]").click();
    await pane.locator("[data-comment-mode=markdown]").click();
    await composer.fill(draft);
    await pane.locator("[data-task-pane-more]").click();
    await pane.locator("[data-task-pane-more-move]").click();
    await moveTo.selectOption(destination.id);
    await move.click();
    const moveError = pane.getByRole("alert").filter({
      hasText: "Post or discard your comment draft before moving this task.",
    });
    await expect(moveError).toBeVisible();
    await expect(composer).toHaveValue(draft);
    await expect(page).toHaveURL(url =>
      url.searchParams.get("project") === project.id && url.searchParams.get("task") === first.id);
    expect(moves).toBe(0);
    expect((await getTask(server, jar, first.id)).task?.effectiveProjectId).toBe(project.id);

    await composer.press("ControlOrMeta+a");
    await composer.press("Backspace");
    await expect(composer).toHaveValue("");
    await move.click();
    await expect(page).toHaveURL(url =>
      url.searchParams.get("project") === destination.id && url.searchParams.get("task") === first.id);
    await expect(pane.locator("[data-task-pane-title]")).toHaveValue(first.title);
    expect((await getTask(server, jar, first.id)).task?.effectiveProjectId).toBe(destination.id);
    expect(moves).toBe(1);
  } finally {
    await server.close();
  }
});
