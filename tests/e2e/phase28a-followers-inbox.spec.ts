import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  USER_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  patchTask,
  startE2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Phase 28 PR-A: followers strip, inbox categories, notification settings popover, and Viewer permissions", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      if (/content security policy|csp/i.test(msg.text())) {
        cspViolations.push(msg.text());
      } else if (!/401 \(Unauthorized\)/.test(msg.text())) {
        consoleErrors.push(msg.text());
      }
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    } else {
      consoleErrors.push(err.message);
    }
  });

  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Phase 28A WS", "p28a-e2e");
    await inviteUser(server, adminJar, ws.id, "member-p28a@example.com", "member");
    await inviteUser(server, adminJar, ws.id, "viewer-p28a@example.com", "viewer");
    const membersRes = await api<{ members: Array<{ userId: string; email: string }> }>(
      server.baseURL,
      `/api/v1/workspaces/${ws.id}/members`,
      { jar: adminJar },
    );
    expect(membersRes.status).toBe(200);
    const memberUserId = membersRes.data.members.find(
      (m) => m.email === "member-p28a@example.com",
    )!.userId;
    const viewerUserId = membersRes.data.members.find(
      (m) => m.email === "viewer-p28a@example.com",
    )!.userId;

    const project = await createProject(server, adminJar, ws.id, "Collab Project");
    const task = await createTask(server, adminJar, project.id, {
      title: "Phase 28A Task",
      dueOn: "2026-12-25",
    });

    // 1. Admin opens task pane, verifies creator auto-follow, adds member as follower
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(
      `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list&task=${task.id}`,
    );
    const followers = page.locator("[data-task-pane-followers]");
    const related = page.locator("[data-pane-group=related] > summary");
    await related.click();
    await expect(followers).toBeVisible();
    await expect(page.locator("[data-task-pane-follow-toggle]")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Add member as follower via + picker
    await page.click("[data-task-pane-follower-add]");
    const select = page.locator("[data-task-pane-follower-select]");
    await expect(select).toBeVisible();
    await select.selectOption(memberUserId);
    await expect(
      page.locator(`[data-task-pane-follower-chip="${memberUserId}"]`),
    ).toBeVisible();

    // Update due date via API to emit due_changed to member
    const patchRes = await patchTask(server, adminJar, task.id, {
      dueOn: "2026-12-28",
      expectedVersion: task.version,
    });
    expect(patchRes.status).toBe(200);

    // 2. Member opens Inbox, verifies due_changed, tests category filter & reload persistence
    await page.context().clearCookies();
    await loginPage(page, server.baseURL, "member-p28a@example.com", USER_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&view=inbox`);
    await expect(page.locator("[data-inbox-category='following']")).toBeVisible();
    await page.click("[data-inbox-category='following']");
    await expect(page).toHaveURL(/inboxCategory=following/);
    await expect(page.locator(".prood-inbox-item")).toHaveCount(1);

    // Reload preserves category filter
    await page.reload();
    await expect(page.locator("[data-inbox-category='following']")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.locator(".prood-inbox-item")).toHaveCount(1);

    // Directed category hides following-only due_changed
    await page.click("[data-inbox-category='directed']");
    await expect(page.locator(".prood-inbox-item")).toHaveCount(0);

    // 3. Notification settings popover: apply "Directed only" preset & verify reload persistence
    await page.click("[data-inbox-prefs-toggle]");
    const popover = page.locator("[data-inbox-notification-prefs]");
    await expect(popover).toBeVisible();
    await page.click("[data-inbox-prefs-preset='directed_only']");
    await expect(
      page.locator("[data-inbox-pref-kind='due_changed']"),
    ).not.toBeChecked();
    await page.reload();
    await page.click("[data-inbox-prefs-toggle]");
    await expect(
      page.locator("[data-inbox-pref-kind='due_changed']"),
    ).not.toBeChecked();

    // 4. Viewer can self-follow/unfollow in Task Pane, cannot see + add follower button
    await page.context().clearCookies();
    await loginPage(page, server.baseURL, "viewer-p28a@example.com", USER_PASSWORD);
    await page.goto(
      `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list&task=${task.id}`,
    );
    await related.click();
    await expect(page.locator("[data-task-pane-followers]")).toBeVisible();
    await expect(page.locator("[data-task-pane-follower-add]")).toHaveCount(0);
    const toggle = page.locator("[data-task-pane-follow-toggle]");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.locator(`[data-task-pane-follower-chip="${viewerUserId}"]`),
    ).toBeVisible();
    // Viewer toggles self-unfollow back to false
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.locator(`[data-task-pane-follower-chip="${viewerUserId}"]`),
    ).toHaveCount(0);

    // 5. Admin removes member follower chip via DELETE /followers/:userId
    await page.context().clearCookies();
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(
      `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list&task=${task.id}`,
    );
    await related.click();
    await expect(
      page.locator(`[data-task-pane-follower-chip="${memberUserId}"]`),
    ).toBeVisible();
    const avatar = page.locator(`[data-quick-follower="${memberUserId}"]`);
    await avatar.click();
    await expect(avatar).toHaveAttribute("aria-expanded", "true");
    await page.click(`[data-task-pane-follower-remove="${memberUserId}"]`);
    await expect(
      page.locator(`[data-task-pane-follower-chip="${memberUserId}"]`),
    ).toHaveCount(0);

    expect(cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
