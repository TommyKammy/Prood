import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace,
  getTask, inviteUser, patchTask, startE2EServer, type E2EServer,
} from "./helpers.js";

async function setup(page: Page, server: E2EServer) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "task-actions");
  const me = await api<{ user: { id: string } }>(server.baseURL, "/api/v1/me", { jar });
  const project = await createProject(server, jar, ws.id, "新サービスの立ち上げ");
  const before = await createTask(server, jar, project.id, { title: "料金表の更新" });
  const task = await createTask(server, jar, project.id, {
    title: "公開ページの原稿を確認する", assigneeId: me.data.user.id,
    description: "最新の料金表と照らし合わせて、サービスの紹介文と価格の表記を確認します。",
    dueOn: "2025-06-20", statusId: project.statuses.find(s => s.category === "todo")!.id,
  });
  const dep = await api(server.baseURL, "/api/v1/tasks/" + task.id + "/dependencies", {
    method: "POST", jar, json: { type: "blocked_by", targetTaskId: before.id },
  });
  expect(dep.status).toBe(201);
  const login = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
    headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.ok()).toBe(true);
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list&task=" + task.id;
  await page.goto(url);
  const pane = page.locator("[data-task-pane]");
  const title = pane.locator("[data-task-pane-title]");
  await expect(title).toHaveValue(task.title);
  await expect(pane.locator("[data-quick-blocked]")).toContainText(before.title);
  return { project, task, before, jar, pane, title, url, ws, user: me.data.user.id };
}

test("quick changes use a single versioned field, undo, private priority and grouped edits", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { project, task, jar, pane, title, user, ws, url } = await setup(page, server);
    const progress = project.statuses.find(s => s.category === "in_progress")!;
    const patches: Record<string, unknown>[] = [];
    page.on("request", r => {
      if (r.method() === "PATCH" && r.url().endsWith("/tasks/" + task.id)) patches.push(r.postDataJSON());
    });
    const undo = pane.locator("[data-quick-undo]");
    const priority = pane.locator("[data-quick-priority]");
    await expect(priority).toBeEnabled();
    await priority.selectOption("high");
    await expect(priority).toHaveAttribute("data-quick-priority", "high");
    await page.reload();
    await expect(priority).toHaveValue("high");
    const member = await inviteUser(server, jar, ws.id, "colleague@example.com", "member");
    const other = await api(server.baseURL, "/api/v1/tasks/" + task.id, { jar: member });
    expect(other.status).toBe(200);
    expect(other.data).not.toHaveProperty("personalPriority");
    await expect(pane.locator(".prood-task-pane-overdue")).toBeVisible();
    await pane.locator(`[data-quick-status="${progress.id}"]`).click();
    await expect(undo).toBeVisible();
    expect(patches).toEqual([{ statusId: progress.id, expectedVersion: expect.any(Number) }]);
    await undo.click();
    await expect(undo).toHaveCount(0);
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.statusId).toBe(task.statusId);
    await pane.locator("[data-quick-calendar]").click();
    const monday = pane.locator('[data-quick-date="monday"]');
    await expect(monday).toHaveCSS("opacity", "1");
    await monday.click();
    await expect(undo).toBeVisible();
    expect(patches.at(-1)).toEqual({ dueOn: expect.any(String), expectedVersion: expect.any(Number) });
    await pane.locator("[data-task-pane-assignee]").click();
    await pane.locator('[data-quick-choice=""]').click();
    await expect(priority).toHaveCount(0);
    await expect(undo).toHaveAttribute("data-quick-undo", "assigneeId");
    await pane.locator("[data-quick-person]").click();
    const search = pane.locator("[data-quick-search]");
    await search.fill(ADMIN_EMAIL);
    await expect(pane.locator(`[data-quick-choice="${user}"]`)).toBeVisible();
    await search.press("Enter");
    await expect(priority).toHaveValue("high");
    await title.fill("Grouped draft");
    await pane.locator(`[data-quick-status="${progress.id}"]`).click();
    expect(patches).toHaveLength(5);
    await pane.locator("[data-task-pane-save]").click();
    await expect(pane.locator("[data-task-pane-save]")).toBeHidden();
    expect(patches[5]).toMatchObject({ title: "Grouped draft", statusId: progress.id });
    await page.reload();
    await expect(title).toHaveValue("Grouped draft");
    await expect(pane.locator("[data-task-pane-status]")).toHaveValue(progress.id);
    await page.goto(url.replace("view=list", "view=board"));
    const card = (id: string) => page.locator(`[data-board-column="${id}"] [data-board-card="${task.id}"]`);
    await expect(card(progress.id)).toBeAttached();
    await pane.locator(`[data-quick-status="${task.statusId}"]`).click();
    await expect(card(task.statusId!)).toBeAttached();
    await expect(card(progress.id)).toHaveCount(0);
  } finally { await server.close(); }
});

test("a related task can be completed without losing edits, discussion mode or scroll", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { title, pane, task, jar, before } = await setup(page, server);
    await title.fill("編集中の原稿");
    await pane.locator("[data-task-desc-mode=markdown]").click();
    await pane.locator("[data-task-pane-description]").fill("書きかけの本文");
    await pane.locator("[data-discussion=activity]").click();
    await pane.locator("[data-pane-group=fields] > summary").click();
    const target = pane.locator("[data-quick-related]").first();
    await target.scrollIntoViewIfNeeded();
    const top = await pane.evaluate(p => { p.scrollTop = 120; return p.scrollTop; });
    await target.click();
    await expect(title).toHaveValue(before.title);
    await pane.locator("[data-task-pane-close]").click();
    await page.locator("[data-task-pane-leave-continue]").click();
    await pane.locator("[data-task-pane-complete-toggle]").click();
    await expect(pane.locator("[data-task-pane-complete-toggle]")).toHaveAttribute("aria-pressed", "true");
    await pane.locator("[data-quick-back]").click();
    await expect(title).toHaveValue("編集中の原稿");
    await expect(pane.locator("[data-task-pane-description]")).toHaveValue("書きかけの本文");
    await expect(pane.locator("[data-discussion=activity]")).toHaveAttribute("aria-pressed", "true");
    await expect(pane.locator("[data-quick-related]")).toContainText(before.title);
    await expect(pane.locator("[data-quick-blocked]")).toHaveCount(0);
    await expect.poll(() => pane.evaluate(p => p.scrollTop)).toBe(top);
    expect((await getTask(server, jar, task.id)).task?.title).toBe(task.title);
    await pane.locator("[data-task-pane-save]").click();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.description).toBe("書きかけの本文");
  } finally { await server.close(); }
});

test("width and tab-scoped comments persist, discard clears drafts and stale undo cannot overwrite", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, jar, task } = await setup(page, server);
    const grip = pane.locator("[data-quick-width]");
    const box = (await grip.boundingBox())!;
    await page.mouse.move(box.x + 3, box.y + 32);
    await page.mouse.down();
    await page.mouse.move(box.x - 61, box.y + 32, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await pane.boundingBox())!.width).toBe(672);
    await grip.press("ArrowRight");
    await expect.poll(async () => (await pane.boundingBox())!.width).toBe(640);
    const composer = pane.locator("timeline-kit textarea");
    await composer.fill("下書きです");
    const other = await page.context().newPage();
    await other.goto(page.url());
    const second = other.locator("[data-task-pane] timeline-kit textarea");
    await expect(second).toHaveValue("");
    await second.fill("別のタブ");
    await other.reload();
    await expect(second).toHaveValue("別のタブ");
    await other.close();
    await page.reload();
    await expect(composer).toHaveValue("下書きです");
    await expect.poll(async () => (await pane.boundingBox())!.width).toBe(640);
    await grip.dblclick();
    await expect.poll(async () => (await pane.boundingBox())!.width).toBe(608);
    await pane.locator("[data-comment-draft-discard]").click();
    await page.reload();
    await expect(composer).toHaveValue("");
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 850 });
      await expect.poll(() => pane.evaluate(p => p.scrollWidth - p.clientWidth)).toBe(0);
      await expect(grip).toBeVisible({ visible: width > 720 });
    }
    await pane.locator("[data-quick-calendar]").click();
    await pane.locator("[data-quick-date=today]").click();
    await expect(pane.locator("[data-quick-undo]")).toBeVisible();
    const current = (await getTask(server, jar, task.id)).task!;
    // Commit a concurrent edit after the UI submitted undo but before the server sees it.
    await page.route("**/api/v1/tasks/" + task.id, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      expect(route.request().postDataJSON()).toEqual({ expectedVersion: current.version, dueOn: task.dueOn });
      const remote = await patchTask(server, jar, task.id, { expectedVersion: current.version, title: "Other editor" });
      expect(remote.status).toBe(200);
      await route.continue();
    });
    await pane.locator("[data-quick-undo]").click();
    await expect(pane.locator("[data-task-pane-conflict]")).toBeVisible();
    await expect(pane.locator("[data-task-pane-due]")).toHaveValue(task.dueOn!);
    expect((await getTask(server, jar, task.id)).task?.title).toBe("Other editor");
    expect((await getTask(server, jar, task.id)).task?.dueOn).toBe(current.dueOn);
  } finally { await server.close(); }
});

test("returning checks task version and comment submission clears the draft", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { task, before, jar, pane, title } = await setup(page, server);
    await title.fill("Unsaved");
    await pane.locator("[data-quick-blocked]").click();
    await expect(title).toHaveValue(before.title);
    const current = (await getTask(server, jar, task.id)).task!;
    const changed = await patchTask(server, jar, task.id, { title: "Remote", expectedVersion: current.version });
    expect(changed.status).toBe(200);
    await pane.locator("[data-quick-back]").click();
    await expect(title).toHaveValue("Unsaved");
    await expect(pane.locator("[data-task-pane-conflict]")).toBeVisible();
    await pane.locator("[data-task-pane-reload-latest]").click();
    await expect(title).toHaveValue("Remote");

    await pane.locator("timeline-kit textarea").fill("Ready for review");
    await pane.locator("timeline-kit [part~='submit-button']").click();
    await expect(pane.locator("timeline-kit [part~='comment']")).toContainText("Ready for review");
    await page.reload();
    await expect(pane.locator("timeline-kit textarea")).toHaveValue("");
    await expect(pane.locator("timeline-kit [part~='comment']")).toHaveCount(1);
  } finally { await server.close(); }
});

test("a failed return to the draft can be retried without losing edits", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, title, task, before } = await setup(page, server);
    await title.fill("Unsaved before navigation");
    await pane.locator("[data-quick-blocked]").click();
    await expect(title).toHaveValue(before.title);
    await page.route("**/api/v1/tasks/" + task.id, route =>
      route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } }), { times: 1 });
    await pane.locator("[data-quick-back]").click();
    await expect(pane.locator("[data-task-pane-error]")).toBeVisible();
    await pane.locator("[data-task-pane-close]").click();
    await expect(page.locator("[data-task-pane-leave-continue]")).toBeVisible();
    await page.locator("[data-task-pane-leave-continue]").click();
    await pane.locator("[data-task-pane-retry]").click();
    await expect(title).toHaveValue("Unsaved before navigation");
    await expect(pane.locator("[data-task-pane-save]")).toBeVisible();
  } finally { await server.close(); }
});

test("typing a due date never sends the first digit or clears an incomplete date", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { task, jar, pane } = await setup(page, server);
    const due = pane.locator("[data-task-pane-due]");
    const dates: string[] = [];
    page.on("request", request => {
      if (request.method() === "PATCH" && request.url().endsWith("/tasks/" + task.id)) {
        dates.push(request.postDataJSON().dueOn);
      }
    });
    // Chrome uses the system's date segment order. Locate the day by
    // stepping each segment up and back before typing the actual change.
    await due.focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    for (let index = 0; index < 3; index++) {
      await page.keyboard.press("ArrowUp");
      const isDay = await due.inputValue() === "2025-06-21";
      await page.keyboard.press("ArrowDown");
      if (isDay) break;
      await page.keyboard.press("ArrowRight");
    }
    await expect(due).toHaveValue(task.dueOn!);
    await page.keyboard.press("2");
    await expect(due).toHaveValue("2025-06-02");
    await expect(due).toBeEnabled();
    await page.keyboard.press("4");
    await expect(due).toHaveValue("2025-06-24");
    await page.keyboard.press("Enter");
    await expect(pane.locator("[data-quick-undo]")).toBeVisible();
    expect(dates).toEqual(["2025-06-24"]);
    await due.focus();
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Tab");
    await expect(pane.locator("[data-task-pane-save]")).toBeVisible();
    await pane.locator("[data-task-pane-save]").click();
    expect((await getTask(server, jar, task.id)).task?.dueOn).toBe("2025-06-24");
    expect(dates).toEqual(["2025-06-24"]);
  } finally { await server.close(); }
});

test("a remote reassignment hides personal priority while preserving a local title draft", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, title, task, jar } = await setup(page, server);
    await title.fill("Local title");
    await expect(pane.locator("[data-quick-priority]")).toBeEnabled();
    const current = (await getTask(server, jar, task.id)).task!;
    const remote = await patchTask(server, jar, task.id, { expectedVersion: current.version, assigneeId: null });
    expect(remote.status).toBe(200);
    await expect(pane.locator("[data-task-pane-remote-update]")).toBeVisible();
    await expect(pane.locator("[data-quick-priority]")).toHaveCount(0);
    await expect(title).toHaveValue("Local title");
    await pane.locator("[data-task-pane-discard]").click();
    await expect(pane.locator("[data-task-pane-assignee]")).toHaveValue("");
  } finally { await server.close(); }
});

test("priority conflicts require a fresh value even if the reload fails", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, jar, ws, title } = await setup(page, server);
    const priority = pane.locator("[data-quick-priority]");
    await title.fill("Local draft");
    const remote = await api(server.baseURL, `/api/v1/workspaces/${ws.id}/my-tasks/${task.id}/priority`, {
      method: "PUT", jar, json: { priority: "high", expectedPriority: null },
    });
    expect(remote.status).toBe(200);
    await page.route("**/api/v1/tasks/" + task.id, route =>
      route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } }), { times: 1 });
    await priority.selectOption("medium");
    const retry = pane.locator("[data-priority-retry]");
    await expect(retry).toBeVisible();
    await expect(priority).toBeDisabled();
    await retry.click();
    await expect(priority).toHaveValue("high");
    await priority.selectOption("medium");
    await expect(priority).toHaveAttribute("data-quick-priority", "medium");
    await expect(pane.locator("[data-priority-error]")).toBeHidden();
    await expect(title).toHaveValue("Local draft");
  } finally { await server.close(); }
});

test("a late approvals response does not swallow a click on a blocking task", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.route("**/api/v1/tasks/*/approvals", async route => {
      await gate;
      await route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } });
    }, { times: 1 });
    const { pane, title, before } = await setup(page, server);
    const warning = pane.locator("[data-quick-blocked]");
    await warning.hover();
    await page.mouse.down();
    release();
    await expect(pane.locator("[data-task-pane-approvals-error]")).toBeAttached();
    await page.mouse.up();
    await expect(title).toHaveValue(before.title);
  } finally { release(); await server.close(); }
});

test("a delayed update for an already saved task keeps the next assignee search open", async ({ page }) => {
  const server = await startE2EServer();
  try {
    // Hold the real SSE notification until the PATCH has completed and the next
    // picker is open. Replay the original payload to the same EventSource.
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          const hold = (event: MessageEvent) => {
            if (JSON.parse(event.data).eventType !== "task.updated") return;
            event.stopImmediatePropagation();
            this.removeEventListener("change", hold);
            window.addEventListener("release-task-update", () => {
              this.dispatchEvent(new MessageEvent("change", { data: event.data, lastEventId: event.lastEventId }));
            }, { once: true });
            document.documentElement.dataset.updateHeld = "true";
          };
          this.addEventListener("change", hold);
        }
      };
    });
    const { pane, user, task, jar } = await setup(page, server);
    await pane.locator("[data-quick-calendar]").click();
    await pane.locator('[data-quick-date="monday"]').click();
    await expect(pane.locator("[data-quick-undo]")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-update-held", "true");
    await pane.locator("[data-task-pane-assignee]").click();
    const search = pane.locator("[data-quick-search]");
    await search.fill(ADMIN_EMAIL);
    await expect(pane.locator(`[data-quick-choice="${user}"]`)).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("release-task-update")));
    await expect(search).toBeFocused();
    await expect(search).toHaveValue(ADMIN_EMAIL);
    await search.clear();
    await pane.locator('[data-quick-choice=""]').click();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.assigneeId).toBeNull();
  } finally { await server.close(); }
});

test("a slow quick save preserves typing and does not apply a second update", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { pane, title, task, jar, project } = await setup(page, server);
    const progress = project.statuses.find(s => s.category === "in_progress")!;
    const patches: Record<string, unknown>[] = [];
    await page.route("**/api/v1/tasks/" + task.id, async route => {
      if (route.request().method() === "PATCH") {
        patches.push(route.request().postDataJSON());
        await gate;
      }
      await route.continue();
    });
    await pane.locator(`[data-quick-status="${progress.id}"]`).click();
    await expect(pane.locator("[data-quick-calendar]")).toBeDisabled();
    await title.fill("Draft while saving");
    release();
    await expect(pane.locator("[data-task-pane-save]")).toBeEnabled();
    await expect(title).toHaveValue("Draft while saving");
    expect(patches).toEqual([{ statusId: progress.id, expectedVersion: expect.any(Number) }]);
    expect((await getTask(server, jar, task.id)).task?.title).toBe(task.title);
    await pane.locator("[data-task-pane-save]").click();
    await expect(pane.locator("[data-task-pane-save]")).toBeHidden();
    expect((await getTask(server, jar, task.id)).task).toMatchObject({ title: "Draft while saving", statusId: progress.id });
  } finally { release(); await server.close(); }
});
