import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse } from "@prood/contracts";
import { addDaysToIsoDate } from "@prood/domain";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, USER_PASSWORD, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, inviteUser, startE2EServer,
} from "./helpers.js";

async function signIn(page: Page, baseURL: string, email: string, password: string) {
  const result = await page.request.post(baseURL + "/api/auth/sign-in/email", {
    headers: { origin: baseURL },
    data: { email, password },
  });
  expect(result.ok()).toBe(true);
}

test("Home metrics open their exact task filters and focus the matching normal approvals", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Home metrics", "metrics");
    const project = await createProject(server, jar, ws.id, "Launch");
    const assigneeId = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
    const today = (await api<MyTasksResponse>(
      server.baseURL, `/api/v1/workspaces/${ws.id}/my-tasks`, { jar },
    )).data.asOfDate;
    const review = await createTask(server, jar, project.id, { title: "Review", dueOn: today, assigneeId });
    await createTask(server, jar, project.id, { title: "Fix typo", dueOn: addDaysToIsoDate(today, -1), assigneeId });
    await createTask(server, jar, project.id, { title: "Later", assigneeId });
    const approval = await api(server.baseURL, `/api/v1/tasks/${review.id}/approvals`, {
      method: "POST", jar, json: { note: "Check the brief" },
    });
    expect(approval.status).toBe(201);
    await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&view=home`);
    const metric = (name: string) => page.locator(`[data-workbench-kpi="${name}"]`);
    const tasks = page.locator("[data-my-row] [data-workbench-task]");
    await expect(metric("approvals")).toContainText("unassigned");
    await metric("approvals").press("Enter");
    await expect(page.locator("[data-home-pending]")).toBeFocused();
    await expect(page.locator("[data-home-pending] [data-workbench-approval]")).toContainText("Check the brief");
    await expect(page.locator("[data-home-pending] [data-workbench-approval]")).toContainText("Unassigned");
    await metric("today").click();
    await expect(tasks).toHaveCount(1);
    await expect(tasks).toHaveAttribute("data-workbench-task", review.id);
    await expect(page).toHaveURL(/myDue=today/);
    await page.goBack();
    await metric("overdue").click();
    await expect(tasks).toHaveText(["Fix typo"]);
    await expect(page).toHaveURL(/myDue=overdue/);
    await page.reload();
    await expect(tasks).toHaveText(["Fix typo"]);
  } finally {
    await server.close();
  }
});

test("Direct project loads and My tasks track the other tab's unread changes without fetching Inbox", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Notifications", "notifications");
    const project = await createProject(server, jar, ws.id, "Launch");
    await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    for (const title of ["Review design", "Check copy"]) {
      const task = await createTask(server, jar, project.id, { title });
      const comment = await api(server.baseURL, `/api/v1/tasks/${task.id}/comments`, {
        method: "POST", jar, json: { body: `Please check @${MEMBER_EMAIL}` },
      });
      expect(comment.status).toBe(201);
    }
    await signIn(page, server.baseURL, MEMBER_EMAIL, USER_PASSWORD);
    const direct = `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`;
    const requests: string[] = [];
    page.on("request", request => requests.push(new URL(request.url()).pathname));
    await page.goto(direct);
    const badge = page.locator("[data-sidebar-inbox-count]");
    await expect(badge).toHaveText("2");
    await page.reload();
    await expect(badge).toHaveText("2");
    expect(requests).toContain(`/api/v1/workspaces/${ws.id}/inbox/unread-count`);

    const inbox = await page.context().newPage();
    await inbox.goto(`${server.baseURL}/?workspace=${ws.id}&view=inbox`);
    await inbox.locator("[data-inbox-read]").first().click();
    await expect(badge).toHaveText("1");
    await page.locator('[data-nav-view="my-tasks"]').click();
    await expect(page.locator("[data-my-count]")).toBeVisible();
    await inbox.locator("[data-inbox-read-all]").click();
    await expect(badge).toHaveCount(0);
    await inbox.locator("[data-inbox-mark-unread]").first().click();
    await expect(badge).toHaveText("1");
    expect(requests).not.toContain(`/api/v1/workspaces/${ws.id}/inbox`);
    expect(requests).not.toContain("/api/v1/approval-requests");
    await page.locator('[data-nav-view="home"]').click();
    await page.locator('[data-workbench-kpi="unread"]').click();
    const tab = (name: string) => page.locator(`[data-inbox-filter="${name}"]`);
    const rows = page.locator("[data-inbox-item]");
    await expect(tab("unread")).toHaveAttribute("aria-pressed", "true");
    await expect(rows).toHaveCount(1);
    await expect(page).toHaveURL(/inboxFilter=unread/);
    await page.reload();
    await expect(tab("unread")).toHaveAttribute("aria-pressed", "true");
    await expect(rows).toHaveCount(1);
    expect(requests).not.toContain("/api/v1/approval-requests");
    // A cached Inbox must not reload its full contents while a project is open.
    // History navigation should then refresh the exact tab, even without a reload.
    await page.locator(`[data-project-id="${project.id}"]`).click();
    await expect(tab("unread")).toHaveCount(0);
    await expect(badge).toHaveText("1");
    const start = requests.length;
    await inbox.locator("[data-inbox-read-all]").click();
    await expect(badge).toHaveCount(0);
    expect(requests.slice(start)).not.toContain(`/api/v1/workspaces/${ws.id}/inbox`);
    await page.goBack();
    await expect(tab("unread")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-inbox-unread-count]")).toHaveText("0");
    await expect(rows).toHaveCount(0);
    await inbox.close();
    await tab("all").click();
    await expect(rows).toHaveCount(2);
    await tab("approvals").click();
    await expect(page).toHaveURL(/inboxFilter=approvals/);
    await expect(page.locator(".prood-workbench-empty")).toContainText("No workflow approvals");
    await expect(rows).toHaveCount(0);
    await expect(page.locator("[data-inbox-read-all]")).toHaveCount(0);
    await page.reload();
    await expect(tab("approvals")).toHaveAttribute("aria-pressed", "true");
    await tab("archived").click();
    await expect(page).toHaveURL(/inboxFilter=archived/);
    await page.reload();
    await expect(tab("archived")).toHaveAttribute("aria-pressed", "true");
    await expect(rows).toHaveCount(0);
  } finally {
    await server.close();
  }
});
