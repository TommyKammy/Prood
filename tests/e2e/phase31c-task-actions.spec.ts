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
    method: "POST", jar, json: { type: "blocked_by", expectedVersion: task.version, targetTaskId: before.id },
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

test("Phase 32-A2 keeps completion and workflow independent across reloads", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { project, task, jar, pane } = await setup(page, server);
    const done = project.statuses.find(s => s.category === "done")!;
    const progress = project.statuses.find(s => s.category === "in_progress")!;
    const toggle = pane.locator("[data-task-pane-complete-toggle]");
    const due = pane.locator("[data-task-pane-due]");
    const overdue = pane.locator(".prood-task-pane-overdue");
    const read = async () => (await getTask(server, jar, task.id)).task;
    await pane.locator(`[data-quick-status="${done.id}"]`).click();
    await expect.poll(read).toMatchObject({ statusId: done.id, completedAt: null });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(overdue).toBeVisible();
    await expect(due).toHaveAttribute("aria-describedby", "prood-task-pane-overdue");
    await expect(due).toHaveAccessibleName(/^(Due date|期限)$/);
    await expect(due).toHaveAccessibleDescription(await overdue.innerText());

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(overdue).toBeHidden();
    await expect(due).not.toHaveAttribute("aria-describedby");
    await expect.poll(read).toMatchObject({ statusId: done.id, completedAt: expect.any(String) });
    const completedAt = (await read())!.completedAt;
    await pane.locator(`[data-quick-status="${progress.id}"]`).click();
    await expect.poll(read).toMatchObject({ statusId: progress.id, completedAt });
    await page.reload();
    await expect(pane.locator("[data-task-pane-status]")).toHaveValue(progress.id);
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(overdue).toBeHidden();

    await toggle.click();
    await expect.poll(read).toMatchObject({ statusId: progress.id, completedAt: null });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(overdue).toBeVisible();
    await expect(due).toHaveAttribute("aria-describedby", "prood-task-pane-overdue");
  } finally { await server.close(); }
});

test("Phase 32-A2 refreshes overdue feedback while preserving edits made during completion", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { task, jar, pane, title } = await setup(page, server);
    const toggle = pane.locator("[data-task-pane-complete-toggle]");
    const due = pane.locator("[data-task-pane-due]");
    const overdue = pane.locator(".prood-task-pane-overdue");
    const patches: Record<string, unknown>[] = [];
    await page.route("**/api/v1/tasks/" + task.id, async route => {
      if (route.request().method() === "PATCH") {
        patches.push(route.request().postDataJSON());
        await gate;
      }
      await route.continue();
    });
    await expect(overdue).toBeVisible();
    await toggle.click();
    await expect.poll(() => patches.length).toBe(1);
    await title.fill("入力中に完了");
    release();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(overdue).toBeHidden();
    await expect(due).not.toHaveAttribute("aria-describedby", "prood-task-pane-overdue");
    await expect.poll(async () => (await getTask(server, jar, task.id)).task).toMatchObject({
      title: "入力中に完了", completedAt: patches[0]!.completedAt, statusId: task.statusId,
    });
    expect(patches[1]).not.toHaveProperty("completedAt");
    expect(patches[1]).not.toHaveProperty("statusId");
  } finally { release(); await server.close(); }
});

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
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.title).toBe("Grouped draft");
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
    await expect(page.locator("[data-task-pane-leave-dialog]")).toHaveCount(0);
    expect((await getTask(server, jar, task.id)).task?.title).toBe("編集中の原稿");
    await pane.locator("[data-task-pane-complete-toggle]").click();
    await expect(pane.locator("[data-task-pane-complete-toggle]")).toHaveAttribute("aria-pressed", "true");
    await pane.locator("[data-quick-back]").click();
    await expect(title).toHaveValue("編集中の原稿");
    await expect(pane.locator("[data-task-pane-description]")).toHaveValue("書きかけの本文");
    await expect(pane.locator("[data-discussion=activity]")).toHaveAttribute("aria-pressed", "true");
    await expect(pane.locator("[data-quick-related]")).toContainText(before.title);
    await expect(pane.locator("[data-quick-blocked]")).toHaveCount(0);
    await expect.poll(() => pane.evaluate(p => p.scrollTop)).toBe(top);
    await expect(pane.locator("[data-task-pane-save]")).toBeHidden();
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
    await pane.locator("[data-comment-mode=markdown]").click();
    await composer.fill("下書きです");
    const other = await page.context().newPage();
    await other.goto(page.url());
    const second = other.locator("[data-task-pane] timeline-kit textarea");
    await expect(second).toHaveValue("");
    await other.locator("[data-comment-mode=markdown]").click();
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
    expect(current.title).toBe("Unsaved");
    const changed = await patchTask(server, jar, task.id, { title: "Remote", expectedVersion: current.version });
    expect(changed.status).toBe(200);
    await pane.locator("[data-quick-back]").click();
    await expect(pane.locator("[data-task-pane-conflict]")).toHaveCount(0);
    await expect(title).toHaveValue("Remote");

    await pane.locator("[data-comment-mode=markdown]").click();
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
    await expect(page.locator("[data-task-pane-leave-dialog]")).toHaveCount(0);
    await pane.locator("[data-task-pane-retry]").click();
    await expect(title).toHaveValue("Unsaved before navigation");
    await expect(pane.locator("[data-task-pane-save]")).toBeHidden();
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
    await due.blur();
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
    await expect(pane.locator("[data-task-pane-conflict]")).toBeVisible();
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
    // A workspace resync can supersede the first load. Hold every approval
    // request until pointer-down, then restore real responses before navigation.
    const approvals = "**/api/v1/tasks/*/approvals";
    await page.route(approvals, async route => {
      await gate;
      await route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } });
    });
    const { pane, title, before } = await setup(page, server);
    const warning = pane.locator("[data-quick-blocked]");
    await warning.hover();
    await page.mouse.down();
    release();
    await expect(pane.locator("[data-task-pane-approvals-error]")).toBeAttached();
    await page.unroute(approvals);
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

test("a slow quick save preserves typing and serializes the following autosave", async ({ page }) => {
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
    await expect(pane.locator("[data-quick-calendar]")).toBeEnabled();
    await expect(title).toHaveValue("Draft while saving");
    expect(patches).toEqual([{ statusId: progress.id, expectedVersion: expect.any(Number) }]);
    expect((await getTask(server, jar, task.id)).task?.title).toBe(task.title);
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.title).toBe("Draft while saving");
    expect(patches).toHaveLength(2);
    expect(patches[1]!.expectedVersion).toBe(Number(patches[0]!.expectedVersion) + 1);
    await expect(pane.locator("[data-task-pane-save]")).toBeHidden();
    expect((await getTask(server, jar, task.id)).task).toMatchObject({ title: "Draft while saving", statusId: progress.id });
  } finally { release(); await server.close(); }
});

test("subtasks are created below the description with their own dates and assignees", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, user, jar } = await setup(page, server);
    const section = pane.locator("[data-task-desc-section] + [data-subtask-drop]");
    const input = section.locator("[data-task-pane-subtask-title]");
    await expect(input).toBeVisible();
    await expect(pane.locator("[data-pane-group=related] [data-task-pane-subtasks]")).toHaveCount(0);
    await section.locator("[data-subtask-date]").click();
    await pane.locator("[data-quick-date=tomorrow]").click();
    await pane.locator("[data-task-pane-close]").click();
    await expect(page.locator("[data-task-pane-leave-dialog]")).toBeVisible();
    await page.keyboard.press("Escape");
    await section.locator("[data-subtask-add]").click();
    await expect(input).toBeFocused();
    await input.fill("Draft outline");
    const dueOn = await section.locator("[data-subtask-date]").innerText();
    await section.locator("[data-subtask-person]").click();
    await pane.locator(`[data-quick-choice="${user}"]`).click();
    await input.press("Enter");
    const row = section.locator("[data-task-pane-subtask]").filter({ hasText: "Draft outline" });
    await expect(row).toBeVisible();
    const id = (await row.getAttribute("data-task-pane-subtask"))! as typeof task.id;
    expect((await getTask(server, jar, id)).task).toMatchObject({ dueOn, assigneeId: user, parentTaskId: task.id });
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    await input.fill("Review outline");
    await input.press("Enter");
    await expect(section.locator("[data-task-pane-subtask]")).toHaveCount(2);
    await expect(pane.locator("[data-quick-links]")).not.toContainText("Draft outline");
    expect((await getTask(server, jar, task.id)).task?.dueOn).toBe(task.dueOn);
    await row.click();
    await expect(pane.locator("[data-task-pane-title]")).toHaveValue("Draft outline");
  } finally { await server.close(); }
});

test("clicking the due value or label opens the same calendar and saves the chosen date", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, jar } = await setup(page, server);
    const field = pane.locator(".prood-pane-date:has([data-task-pane-due])");
    await field.locator("[data-task-pane-due]").click();
    await expect(pane.locator("[data-quick-day='2025-06-20']")).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await field.locator("label").click();
    await pane.locator("[data-quick-day='2025-06-24']").click();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.dueOn).toBe("2025-06-24");
    await field.locator("[data-task-pane-clear-due]").click();
    await expect(pane.locator("[data-quick-picker]")).toHaveCount(0);
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.dueOn).toBeNull();
    const padding = () => field.evaluate(el => getComputedStyle(el, "::after").paddingInlineStart);
    await pane.locator("[data-task-pane-title]").hover();
    await expect.poll(padding).toBe("0px");
    await field.locator("[data-task-pane-due]").click();
    await expect(pane.locator(".prood-quick-month")).toBeVisible();
    expect(await padding()).toBe("0px");
    await page.keyboard.press("Escape");
    await field.locator("[data-task-pane-due]").hover();
    expect(await padding()).toBe("0px");
  } finally { await server.close(); }
});

test("Nobita description handles reorder blocks and the result survives saving", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, jar } = await setup(page, server);
    await pane.locator("[data-task-desc-preview]").click();
    const editor = pane.locator("[data-task-desc-editor]");
    await expect(editor.locator(".nb-drag")).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Second paragraph");
    const handle = editor.locator(".nb-drag").last();
    await expect(editor.locator(".nb-drag")).toHaveCount(2);
    await expect(handle).toBeInViewport({ ratio: 1 });
    await handle.dragTo(editor.locator(".nb-row").first(), { targetPosition: { x: 10, y: 4 } });
    await expect(pane.locator("[data-task-pane-description]")).toHaveValue(/^Second paragraph[\s\S]+最新/);
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.description).toMatch(/^Second paragraph[\s\S]+最新/);
    await expect(editor).toBeVisible();
    await pane.locator("[data-task-pane-title]").click();
    await expect(editor).toBeHidden();
    await expect(pane.locator("[data-task-desc-preview]")).toContainText("Second paragraph");
    await expect(pane.locator("[data-task-pane-title]")).toBeFocused();
  } finally { await server.close(); }
});

test("Nobita comments round-trip through Markdown, restore drafts and reset on successful post", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane } = await setup(page, server);
    const start = pane.locator("[data-comment-start]");
    const body = pane.locator("[data-comment-editor] .nb-body");
    const textarea = pane.locator("timeline-kit textarea");
    await start.click();
    await expect(body).toBeVisible();
    await page.keyboard.insertText("公開の準備");
    await expect(textarea).toHaveValue("公開の準備");
    await pane.locator("[data-comment-mode=markdown]").click();
    await textarea.fill("**公開の準備**");
    await pane.locator("[data-comment-mode=rich]").click();
    await expect(body).toContainText("公開の準備");
    await pane.locator("[data-task-pane-close]").click();
    await page.locator("[data-task-pane-leave-keep-comment]").click();
    await expect(pane).toHaveCount(0);
    await page.locator("[data-inline-edit-title]").filter({ hasText: "公開ページ" }).click();
    await expect(start).toContainText("公開の準備");
    await start.click();
    await expect(body).toContainText("公開の準備");
    await pane.locator("[part~=submit-button]").click();
    await expect(pane.locator("[data-comment-body] strong")).toHaveText("公開の準備");
    await expect(textarea).toHaveValue("");
    await start.click();
    await expect(body).not.toContainText("公開の準備");
  } finally { await server.close(); }
});

test("Nobita mention selection and editing keep a single comment through submission", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane } = await setup(page, server);
    await pane.locator("[data-comment-start]").click();
    const editor = pane.locator("[data-comment-editor]");
    const body = editor.locator(".nb-body");
    await expect(body).toBeFocused();
    await page.keyboard.type("Hi @");
    const choice = editor.locator(".nb-menu-item").filter({ hasText: ADMIN_EMAIL });
    await expect(choice).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(pane.locator("timeline-kit textarea")).toHaveValue("Hi @" + ADMIN_EMAIL);
    const post = pane.locator("[part~=submit-button]");
    let submissions = 0;
    page.on("request", request => {
      if (request.method() === "POST" && request.url().includes("/timeline/comments?")) submissions++;
    });
    await body.dispatchEvent("compositionstart", { bubbles: true, composed: true });
    await post.evaluate((button: HTMLButtonElement) => button.form!.requestSubmit());
    await expect(pane.locator("timeline-kit textarea")).toHaveValue("Hi @" + ADMIN_EMAIL);
    expect(submissions).toBe(0);
    await body.dispatchEvent("compositionend", { bubbles: true, composed: true });
    await post.click();
    await expect(pane.locator("[data-comment-body]")).toContainText(ADMIN_EMAIL);
    expect(submissions).toBe(1);
    await pane.locator("[part~=entry-action]").filter({ hasText: "Edit" }).first().click();
    const edit = pane.locator("[data-comment-edit-editor] .nb-body");
    await expect(edit).toBeFocused();
    await page.keyboard.insertText(" updated");
    await expect(pane.locator("[data-task-pane-comment-edit-input]")).toHaveValue(/updated/);
    await pane.locator("[data-task-pane-comment-save]").click();
    await expect(pane.locator("[data-comment-body]")).toContainText("updated");
    await page.reload();
    await expect(pane.locator("[data-comment-body]")).toHaveCount(1);
    await expect(pane.locator("[data-comment-body]")).toContainText("updated");
  } finally { await server.close(); }
});

test("Nobita preserves a frozen comment while the server cannot confirm submission", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane } = await setup(page, server);
    await page.route("**/timeline/comments?*", route =>
      route.fulfill({ status: 422, json: { error: { code: "VALIDATION_ERROR" } } }));
    await pane.locator("[data-comment-start]").click();
    const body = pane.locator("[data-comment-editor] .nb-body");
    await expect(body).toBeFocused();
    await page.keyboard.insertText("Keep this comment");
    await pane.locator("[part~=submit-button]").click();
    await expect(body).toHaveAttribute("contenteditable", "false");
    await expect(pane.locator("[data-comment-mode=markdown]")).toBeDisabled();
    await expect(body).toHaveText("Keep this comment");
    await expect(pane.locator("timeline-kit textarea")).toHaveValue("Keep this comment");
    await expect(pane.locator("[data-comment-body]")).toHaveCount(0);
  } finally { await server.close(); }
});

test("autosave preserves the active editor and queues edits made during a request", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    const { pane, title, task, jar } = await setup(page, server);
    const versions: number[] = [];
    await page.route("**/api/v1/tasks/" + task.id, async route => {
      if (route.request().method() === "PATCH") {
        versions.push(route.request().postDataJSON().expectedVersion);
        if (versions.length === 1) await pending;
      }
      await route.continue();
    });
    await title.focus();
    await title.dispatchEvent("compositionstart");
    await title.fill("変換途中");
    await page.waitForTimeout(750); // longer than the idle interval
    expect(versions).toEqual([]);
    await title.dispatchEvent("compositionend");
    await title.fill("確定したタイトル");
    await expect.poll(() => versions.length).toBe(1);
    await expect(pane.locator("[data-task-pane-dirty-bar]")).toBeHidden();
    await pane.locator("[data-task-desc-preview]").click();
    const editor = pane.locator("[data-task-desc-editor] .nb-body").first();
    await expect(editor).toBeVisible();
    await page.keyboard.press("End");
    await page.keyboard.insertText("追加入力");
    release();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.description).toContain("追加入力");
    expect(versions).toEqual([versions[0], versions[0]! + 1]);
    await page.keyboard.insertText("も保存");
    await pane.locator("[data-task-pane-close]").click();
    await expect(pane).toHaveCount(0);
    await expect(page.locator("[data-task-pane-leave-dialog]")).toHaveCount(0);
    const saved = (await getTask(server, jar, task.id)).task!;
    expect(saved.title).toBe("確定したタイトル");
    expect(saved.description).toContain("追加入力も保存");
  } finally { release(); await server.close(); }
});

test("Markdown returns to preview outside, a failed close retains edits and recovery saves them", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, title, task, jar } = await setup(page, server);
    const endpoint = "**/api/v1/tasks/" + task.id;
    await page.route(endpoint, route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } })
      : route.continue());
    await pane.locator("[data-task-desc-mode=markdown]").click();
    await pane.locator("[data-task-pane-description]").fill("**下書き**");
    await title.click();
    await expect(pane.locator("[data-task-desc-preview] strong")).toHaveText("下書き");
    await pane.locator("[data-task-pane-close]").click();
    await expect(pane.locator("[data-task-pane-save]")).toBeVisible();
    await expect(pane.locator("[data-task-pane-description]")).toHaveValue("**下書き**");
    expect((await getTask(server, jar, task.id)).task?.description).toBe(task.description);
    await page.unroute(endpoint);
    await title.fill("接続回復");
    await page.keyboard.press("Escape");
    await expect(pane).toHaveCount(0);
    expect((await getTask(server, jar, task.id)).task).toMatchObject({ title: "接続回復", description: "**下書き**" });
  } finally { await server.close(); }
});

test("autosave keeps the original-item link in sync without replacing the description editor", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, before, jar, url, ws } = await setup(page, server);
    const original = url.replace(task.id, before.id);
    const link = pane.locator("[data-task-source]");
    await pane.locator("[data-task-desc-mode=markdown]").click();
    const description = pane.locator("[data-task-pane-description]");
    await description.fill(original + "\n追記");
    await expect(link).toHaveAttribute("href", original);
    await expect(description).toBeFocused();

    const inbox = server.baseURL + "/?workspace=" + ws.id + "&view=inbox";
    await description.fill(inbox);
    await expect(link).toHaveAttribute("href", inbox);
    await expect(description).toBeFocused();

    await description.fill("通常の説明");
    await expect(link).toHaveCount(0);
    await expect(description).toBeFocused();
    expect((await getTask(server, jar, task.id)).task?.description).toBe("通常の説明");
    await page.reload();
    await expect(pane.locator("[data-task-desc-preview]")).toContainText("通常の説明");
    await expect(link).toHaveCount(0);
  } finally { await server.close(); }
});

test("only the editor frame and mode switch keep the description in edit mode", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, jar } = await setup(page, server);
    const preview = pane.locator("[data-task-desc-preview]");
    const editor = pane.locator("[data-task-desc-editor]");
    await preview.click();
    await expect(editor.locator(".nb-body").first()).toBeVisible();
    await page.keyboard.insertText("枠の外で確定");
    await editor.locator(".nb-body").first().click();
    await expect(editor).toBeVisible();
    const rect = (await editor.boundingBox())!;
    await page.mouse.click(rect.x + rect.width / 2, rect.y - 4);
    await expect(editor).toBeHidden();
    await expect(preview).toContainText("枠の外で確定");
    await preview.click();
    await expect(editor.locator(".nb-body").first()).toBeVisible();
    await pane.locator("[data-task-desc-mode=markdown]").click();
    await expect(pane.locator("[data-task-pane-description]")).toHaveValue(/枠の外で確定/);
    await pane.locator(".prood-desc-header .prood-label").click();
    await expect(preview).toBeVisible();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.description).toContain("枠の外で確定");
    await preview.click();
    await expect(editor.locator(".nb-body").first()).toBeVisible();
    const below = (await editor.boundingBox())!;
    await page.mouse.click(below.x + below.width / 2, below.y + below.height + 4);
    await expect(preview).toBeVisible();
  } finally { await server.close(); }
});

test("one calendar saves both endpoints atomically, cancels partial ranges and clears dates", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, jar } = await setup(page, server);
    const due = pane.locator("[data-task-pane-due]");
    const start = pane.locator("[data-task-pane-start]");
    const picker = pane.locator("[data-quick-picker]");
    const endpoint = (key: string) => picker.locator(`[data-date-endpoint="${key}"]`);
    const day = (date: string) => picker.locator(`[data-quick-day="${date}"]`);
    const read = async () => (await getTask(server, jar, task.id)).task!;
    const patches: unknown[] = [];
    page.on("request", req => {
      if (req.method() === "PATCH" && req.url().endsWith("/tasks/" + task.id)) patches.push(req.postDataJSON());
    });
    await due.click();
    await expect(endpoint("due")).toBeFocused();
    await endpoint("start").click();
    await day("2025-06-25").click();
    await expect(endpoint("due")).toBeFocused();
    await expect(day("2025-06-20")).toHaveAttribute("aria-pressed", "false");
    await expect(endpoint("due")).not.toContainText("2025-06-20");
    await expect(start).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(due).toHaveValue(task.dueOn!);
    expect(patches).toHaveLength(0);

    await due.click();
    await endpoint("start").click();
    await day("2025-06-25").click();
    await picker.getByRole("button", { name: "Next month" }).click();
    await day("2025-07-03").click();
    await expect(picker).toHaveCount(0);
    await expect.poll(read).toMatchObject({ startOn: "2025-06-25", dueOn: "2025-07-03" });
    expect(patches).toEqual([expect.objectContaining({ startOn: "2025-06-25", dueOn: "2025-07-03" })]);
    await page.reload();
    await expect(start).toHaveValue("2025-06-25");
    await expect(due).toHaveValue("2025-07-03");
    await page.setViewportSize({ width: 390, height: 844 });
    await due.click();
    await expect(endpoint("start")).toBeFocused();
    await expect(day("2025-06-25")).toHaveAttribute("aria-pressed", "true");
    await expect(day("2025-06-28")).toHaveAttribute("data-in-range", "");
    await expect(picker.locator("[data-date-clear]")).toBeInViewport();
    await picker.locator("[data-date-remove=start]").click();
    await expect.poll(read).toMatchObject({ startOn: null, dueOn: "2025-07-03" });
    await due.click();
    await endpoint("start").click();
    await day("2025-07-12").click();
    await day("2025-07-06").click();
    await expect.poll(read).toMatchObject({ startOn: "2025-07-06", dueOn: "2025-07-12" });
    await pane.locator("[data-task-pane-clear-due]").click();
    await expect.poll(read).toMatchObject({ startOn: null, dueOn: null });
    await expect(start).toHaveValue("");
    await expect(due).toHaveValue("");
  } finally { await server.close(); }
});

test("switching description modes without editing preserves raw Markdown on the next save", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, title, task, jar } = await setup(page, server);
    const raw = "* first\n* second\n\n\n__Unchanged__";
    const description = pane.locator("[data-task-pane-description]");
    const md = pane.locator("[data-task-desc-mode=markdown]");
    await md.click();
    await description.fill(raw);
    await title.click();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.description).toBe(raw);
    await pane.locator("[data-task-desc-preview]").click();
    await expect(pane.locator("[data-task-desc-editor] .nb-body").first()).toBeVisible();
    await md.click();
    await expect(description).toHaveValue(raw);
    await title.fill("Title change only");
    await pane.locator("[data-task-pane-close]").click();
    await expect(pane).toHaveCount(0);
    expect((await getTask(server, jar, task.id)).task).toMatchObject({ description: raw, title: "Title change only" });
  } finally { await server.close(); }
});

test("subtask creation remains usable throughout a delayed parent autosave", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { pane, title, task, jar } = await setup(page, server);
    const endpoint = "**/api/v1/tasks/" + task.id;
    await page.route(endpoint, async route => {
      if (route.request().method() === "PATCH") await gate;
      await route.continue();
    });
    const pending = page.waitForRequest(req => req.method() === "PATCH" && req.url().endsWith("/tasks/" + task.id));
    await title.fill("Edited parent");
    await pending;
    const input = pane.locator("[data-task-pane-subtask-title]");
    await input.fill("Child added during save");
    await input.press("Enter");
    await expect(pane.locator("[data-task-pane-subtask] .prood-subtask-name")).toHaveText("Child added during save");
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    await input.fill("Next child");
    release();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.title).toBe("Edited parent");
    await expect(input).toHaveValue("Next child");
    await expect(input).toBeEnabled();
    await expect(input).toBeFocused();
  } finally { release(); await server.close(); }
});

test("Escape cancels keyboard date entry before closing or saving an intermediate date", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane, task, jar } = await setup(page, server);
    const due = pane.locator("[data-task-pane-due]");
    await due.focus();
    await page.keyboard.press("ArrowDown");
    expect(await due.inputValue()).not.toBe(task.dueOn);
    await page.keyboard.press("Escape");
    await expect(due).toHaveValue(task.dueOn!);
    await expect(pane).toBeVisible();
    await pane.locator('[data-pane-group="fields"] summary').first().click();
    const start = pane.locator("[data-task-pane-start]");
    await start.focus();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Escape");
    await expect(start).toHaveValue("");
    await pane.locator("[data-task-pane-close]").click();
    await expect(pane).toHaveCount(0);
    expect((await getTask(server, jar, task.id)).task).toMatchObject({
      dueOn: task.dueOn, startOn: null, version: task.version,
    });
  } finally { await server.close(); }
});

test("a late autosave failure does not strand edits typed after the request", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { pane, title, task, jar } = await setup(page, server);
    const titles: string[] = [];
    await page.route("**/api/v1/tasks/" + task.id, async route => {
      if (route.request().method() === "PATCH") {
        titles.push(route.request().postDataJSON().title);
        if (titles.length === 1) {
          await gate;
          return route.fulfill({ status: 503, json: { code: "INTERNAL", messageKey: "error.generic" } });
        }
      }
      await route.continue();
    });
    await title.fill("Earlier draft");
    await expect.poll(() => titles.length).toBe(1);
    await title.fill("Newer draft");
    release();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.title).toBe("Newer draft");
    await expect(pane.locator("[data-task-pane-dirty-bar]")).toHaveAttribute("data-dirty", "false");
    expect(titles).toEqual(["Earlier draft", "Newer draft"]);
  } finally { release(); await server.close(); }
});

test("leaving the editor while a pasted image uploads retains the image and the new focus", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { pane, title, task, jar } = await setup(page, server);
    await page.route("**/api/v1/attachments", async route => {
      if (route.request().method() === "POST") await gate;
      await route.continue();
    });
    await pane.locator("[data-task-desc-preview]").click();
    const editor = pane.locator("[data-task-desc-editor] .nb-body").first();
    const pending = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/api/v1/attachments"), { timeout: 8000 });
    await editor.evaluate((node, base64) => {
      const clipboardData = new DataTransfer();
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      clipboardData.items.add(new File([bytes], "inline.png", { type: "image/png" }));
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true, composed: true }));
    }, Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082", "hex").toString("base64"));
    await pending;
    await title.click();
    await expect(editor).toBeHidden();
    release();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.description).toContain("![inline.png]");
    await expect(title).toBeFocused();
    await expect(pane.locator("[data-task-desc-preview] img")).toBeVisible();
  } finally { release(); await server.close(); }
});

test("a quick update keeps focus in the subtask draft entered while saving", async ({ page }) => {
  const server = await startE2EServer();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { pane, project, task } = await setup(page, server);
    const progress = project.statuses.find(s => s.category === "in_progress")!;
    await page.route("**/api/v1/tasks/" + task.id, async route => {
      if (route.request().method() === "PATCH") await gate;
      await route.continue();
    });
    await pane.locator(`[data-quick-status="${progress.id}"]`).click();
    const input = pane.locator("[data-task-pane-subtask-title]");
    await input.fill("First");
    release();
    await expect(pane.locator("[data-quick-undo]")).toBeVisible();
    await expect(input).toBeFocused();
    await page.keyboard.insertText(" child");
    await expect(input).toHaveValue("First child");
  } finally { release(); await server.close(); }
});

test("Nobita resolves a lost comment response without a duplicate post", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane } = await setup(page, server);
    const submissions: string[] = [];
    await page.route("**/timeline/comments?*", async route => {
      submissions.push(route.request().postDataJSON().submissionId);
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("connectionreset");
    });
    await pane.locator("[data-comment-start]").click();
    await expect(pane.locator("[data-comment-editor] .nb-body")).toBeFocused();
    await page.keyboard.insertText("Only once");
    await pane.locator("[part~=submit-button]").click();
    await expect(pane.locator("[data-comment-body]")).toHaveCount(1);
    await expect(pane.locator("[data-comment-body] p")).toHaveText(["Only once"]);
    await expect(pane.locator("timeline-kit textarea")).toHaveValue("");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toBeTruthy();
    await page.reload();
    await expect(pane.locator("[data-comment-body]")).toHaveCount(1);
    await expect(pane.locator("[data-comment-body] p")).toHaveText(["Only once"]);
  } finally { await server.close(); }
});

test("Approval form reuses the key after an unavailable response and reload", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { pane } = await setup(page, server);
    const keys: string[] = [];
    await page.route("**/approvals*", async route => {
      if (route.request().method() !== "POST") return route.continue();
      keys.push(route.request().postDataJSON().idempotencyKey);
      if (keys.length === 1) return route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE" } } });
      await route.continue();
    });
    const submit = async () => {
      const form = pane.locator("[data-task-pane-approval-request]");
      if (!await form.isVisible()) await pane.locator("[data-pane-group=requests] > summary").click();
      await pane.locator("[data-task-pane-approval-note]").fill("Review");
      await pane.locator("[data-task-pane-approval-request-submit]").click();
    };
    await submit();
    await expect.poll(() => keys.length).toBe(1);
    await expect(pane.locator("[data-task-pane-approval-request-submit]")).toBeEnabled();
    await page.reload();
    await submit();
    await expect(pane.locator("[data-task-pane-approval-status=pending]")).toBeVisible();
    expect(keys[0]).toBeTruthy();
    expect(keys).toEqual([keys[0], keys[0]]);
  } finally { await server.close(); }
});
