import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse } from "@prood/contracts";
import { addDaysToIsoDate } from "@prood/domain";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Phase 29 PR-A: Home agenda, waiting on, project progress, inline composer, and My Tasks 5-bucket bulk reschedule", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    }
  });

  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Daily Studio", "daily-studio");
    const prj = await createProject(server, adminJar, ws.id, "Launch");
    await inviteUser(server, adminJar, ws.id, "bob@example.com", "member");
    const membersRes = await api<{ members: Array<{ userId: string; email: string }> }>(
      server.baseURL,
      `/api/v1/workspaces/${ws.id}/members`,
      { jar: adminJar },
    );
    const memberId = membersRes.data.members.find((m) => m.email === "bob@example.com")!.userId;
    const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar: adminJar })).data.user.id;
    const today = (
      await api<MyTasksResponse>(server.baseURL, `/api/v1/workspaces/${ws.id}/my-tasks`, { jar: adminJar })
    ).data.asOfDate;

    const overdueDate = addDaysToIsoDate(today, -3);
    const laterDate = addDaysToIsoDate(today, 14);

    // Create overdue task assigned to admin, later task assigned to admin, and delegated task assigned to Bob
    await createTask(server, adminJar, prj.id, {
      title: "Overdue Report",
      assigneeId: me,
      dueOn: overdueDate,
    });
    await createTask(server, adminJar, prj.id, {
      title: "Future Plan",
      assigneeId: me,
      dueOn: laterDate,
    });
    await createTask(server, adminJar, prj.id, {
      title: "Delegated Check",
      assigneeId: memberId,
      dueOn: overdueDate,
    });

    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&view=home`);

    // UX-211 Waiting On & UX-212 Project Progress & Inline Composer
    await expect(page.locator("[data-home-waiting]")).toContainText("Delegated Check");
    await expect(page.locator(`[data-project-progress="${prj.id}"] progress`)).toBeVisible();
    await expect(page.locator("[data-home-composer]")).toBeVisible();
    await expect(page.locator('[data-workbench-view="home"]')).not.toContainText(/portfolio|budget|investment/i);

    await page.fill("[data-home-composer-title]", "Inline Today Task");
    await page.click("[data-home-composer-submit]");
    await expect(page.locator("[data-home-composer-status]")).toContainText("Inline Today Task");
    // UX-210 Today's Agenda picks up the newly created today task
    await expect(page.locator("[data-home-agenda]")).toContainText("Inline Today Task");

    // UX-215 My Tasks 5-bucket auto-grouping & bulk overdue reschedule
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&view=my-tasks`);
    await expect(page.locator('[data-my-group="overdue"]')).toContainText("Overdue Report");
    await expect(page.locator('[data-my-group="today"]')).toContainText("Inline Today Task");
    await expect(page.locator('[data-my-group="later"]')).toContainText("Future Plan");

    await page.click('[data-my-reschedule-preset="today"]');
    await expect(page.locator("[data-my-reschedule-status]")).toBeVisible();
    await expect(page.locator('[data-my-group="today"]')).toContainText("Overdue Report");
    await expect(page.locator('[data-my-group="overdue"]')).toHaveCount(0);

    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});
