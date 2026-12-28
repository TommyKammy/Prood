import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse } from "@prood/contracts";
import { addDaysToIsoDate } from "@prood/domain";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, USER_PASSWORD, VIEWER_EMAIL, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, getTask, inviteUser, patchTask, startE2EServer,
  type CookieJar,
} from "./helpers.js";

async function openMyTasks(page: Page, baseURL: string, email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await page.locator('[data-nav-view="my-tasks"]').click();
  await expect(page.locator("[data-my-count]")).toBeVisible();
}

test("My tasks filters, groups, prioritizes and edits assigned work across projects", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const me = await api<MeResponse>(server.baseURL, "/api/v1/me", { jar });
    const ws = await createWorkspace(server, jar, "Assigned", "my-work");
    const a = await createProject(server, jar, ws.id, "Design");
    const b = await createProject(server, jar, ws.id, "Release");
    const base = `/api/v1/workspaces/${ws.id}/my-tasks`;
    const mine = () => api<MyTasksResponse>(server.baseURL, base, { jar });
    const today = (await mine()).data.asOfDate;
    const next = addDaysToIsoDate(today, 7);
    const assigneeId = me.data.user.id;
    const first = await createTask(server, jar, a.id, { title: "Sketch", assigneeId, dueOn: today });
    const second = await createTask(server, jar, b.id, { title: "Publish", assigneeId, dueOn: next });
    const third = await createTask(server, jar, a.id, { title: "Copy", assigneeId });
    await createTask(server, jar, a.id, { title: "Unassigned" });
    await openMyTasks(page, server.baseURL);
    const action = (name: string) => page.locator(`[data-my-action="${name}"]`);
    const due = (name: string) => page.locator(`[data-my-due="${name}"]`).click();
    const names = page.locator("[data-my-row] [data-workbench-task]");
    const priority = action("priority-" + second.id);
    await expect(names).toHaveText(["Sketch", "Publish", "Copy"]);
    await due("this_week");
    await expect(names).toHaveText(["Sketch"]);
    await due("next_week");
    await expect(names).toHaveText(["Publish"]);
    await due("none");
    await expect(names).toHaveText(["Copy"]);
    await due("all");
    await action("group").selectOption("project");
    await expect(page.locator(`[data-my-group="${a.id}"] [data-workbench-task]`)).toHaveText(["Sketch", "Copy"]);
    await expect(page.locator(`[data-my-group="${b.id}"] h2`)).toContainText("Release");
    await action("group").selectOption("none");
    await action("sort").selectOption("priority");
    await priority.selectOption("high");
    await expect(names).toHaveText(["Publish", "Sketch", "Copy"]);
    await expect(priority).toBeEnabled();
    expect((await mine()).data.priorities).toEqual({ [second.id]: "high" });
    expect((await getTask(server, jar, second.id)).task?.version).toBe(second.version);
    await page.reload();
    await expect(priority).toHaveValue("high");
    await action("edit-" + third.id).click();
    const title = action("title");
    await title.fill("  コピーを確認  ");
    await title.dispatchEvent("compositionstart");
    await title.press("Enter");
    await title.dispatchEvent("compositionend");
    await expect(title).toHaveValue("  コピーを確認  ");
    await action("date").fill(today);
    await action("save").click();
    await expect(names).toContainText(["コピーを確認"]);
    const edited = (await getTask(server, jar, third.id)).task!;
    expect(edited).toMatchObject({ title: "コピーを確認", dueOn: today });
    await due("today");
    await expect(names).toHaveCount(2);
    await action("toggle-" + first.id).click();
    await expect(names).toHaveText(["コピーを確認"]);
    await action("completion").selectOption("completed");
    await expect(names).toHaveText(["Sketch"]);
    await action("toggle-" + first.id).click();
    await expect(names).toHaveCount(0);
    await action("completion").selectOption("incomplete");
    await expect(names).toHaveCount(2);

    await page.locator("[data-my-add]").click();
    await expect(page.locator("[data-quick-self]")).toBeChecked();
    await expect(page.locator("#quick-due")).toHaveValue(today);
    await page.locator("[data-quick-title]").fill("Check the copy");
    await page.locator("[data-quick-submit]").click();
    await expect(names).toContainText(["Check the copy"]);
    await expect(page.locator("[data-my-due=today]")).toHaveAttribute("aria-pressed", "true");

    // A concurrent editor changes the same row. Preserve the local draft without overwriting the server.
    await page.setViewportSize({ width: 375, height: 743 });
    await expect(page.locator("[data-mobile-bar]")).toBeVisible();
    await action("date-" + third.id).click();
    await title.fill("My unsaved draft");
    expect((await patchTask(server, jar, third.id, { title: "Updated elsewhere", expectedVersion: edited.version })).status).toBe(200);
    await expect(page.locator(".prood-my-list [role=alert]")).toContainText("Updated elsewhere");
    await expect(title).toHaveValue("My unsaved draft");
    await expect(action("save")).toBeDisabled();
    await expect(page.locator(".prood-my-list")).toBeVisible();
    expect(await page.locator(".prood-my-list").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await title.press("Escape");
    await expect(names).toContainText(["Updated elsewhere"]);
    await page.locator(`[data-workbench-task="${third.id}"]`).click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue("Updated elsewhere");
  } finally {
    await server.close();
  }
});

test("Personal priorities are scoped to the current assignee and do not overwrite a concurrent change", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const admin = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, admin, "Priority", "priority");
    const project = await createProject(server, admin, ws.id, "Planning");
    const member = await inviteUser(server, admin, ws.id, MEMBER_EMAIL, "member");
    const viewer = await inviteUser(server, admin, ws.id, VIEWER_EMAIL, "viewer");
    const user = async (jar: CookieJar) => (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
    const task = await createTask(server, admin, project.id, { title: "My assignment", assigneeId: await user(admin) });
    const path = `/api/v1/workspaces/${ws.id}/my-tasks`;
    const change = (jar: CookieJar, priority: string | null, expectedPriority: string | null = null) =>
      api(server.baseURL, `${path}/${task.id}/priority`, { method: "PUT", jar, json: { priority, expectedPriority } });
    expect((await change(member, "high")).status).toBe(404);
    expect((await change(admin, "urgent")).status).toBe(400);
    const writes = await Promise.all([change(admin, "low"), change(admin, "medium")]);
    expect(writes.map(w => w.status).sort()).toEqual([200, 409]);
    const mine = async (jar: CookieJar) => (await api<MyTasksResponse>(server.baseURL, path, { jar })).data;
    const saved = (await mine(admin)).priorities?.[task.id];
    expect(saved).toBe(writes[0]!.status === 200 ? "low" : "medium");
    expect((await change(admin, null, saved)).status).toBe(200);
    expect((await mine(admin)).priorities?.[task.id]).toBeUndefined();
    expect((await change(admin, "high")).status).toBe(200);
    // Priority is a scalar preference. Returning to the displayed value permits the edit.
    expect((await change(admin, "low", "high")).status).toBe(200);
    expect((await change(admin, "high", "low")).status).toBe(200);
    expect((await change(admin, "medium", "high")).status).toBe(200);
    expect((await patchTask(server, admin, task.id, { assigneeId: await user(member), expectedVersion: task.version })).status).toBe(200);
    expect((await mine(admin)).priorities).toBeUndefined();
    expect((await mine(member)).priorities).toBeUndefined();
    expect((await change(admin, "low", "high")).status).toBe(404);
    expect((await change(member, "medium")).status).toBe(200);
    expect((await patchTask(server, admin, task.id, { assigneeId: await user(viewer), expectedVersion: task.version + 1 })).status).toBe(200);
    expect((await change(viewer, "low")).status).toBe(403);
    await openMyTasks(page, server.baseURL, VIEWER_EMAIL, USER_PASSWORD);
    await expect(page.locator("[data-my-priority]")).toBeDisabled();
    await expect(page.locator("[data-my-add], .prood-my-edit")).toHaveCount(0);
    await expect(page.locator(".prood-my-check")).toHaveRole("img");
    await expect(page.locator("button.prood-my-check, [data-completion-id]")).toHaveCount(0);
  } finally {
    await server.close();
  }
});
