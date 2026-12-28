import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse, ProjectMemberResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, USER_PASSWORD, inviteUser,
  api, bootstrapAdmin, createProject, createTask, createWorkspace, getTask, startE2EServer,
} from "./helpers.js";

async function login(page: Page, url: string) {
  const response = await page.request.post(url + "/api/auth/sign-in/email", {
    headers: { origin: url },
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(response.ok()).toBe(true);
}

async function setup(server: Awaited<ReturnType<typeof startE2EServer>>) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "studio");
  const project = await createProject(server, jar, ws.id, "Launch");
  const wsUrl = "/api/v1/workspaces/" + ws.id;
  const today = (await api<MyTasksResponse>(server.baseURL, wsUrl + "/my-tasks", { jar })).data.asOfDate;
  const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
  return { jar, ws, project, url, me, today };
}

test("estimate edits and workload previews keep cancel, conflict and confirm separate", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, url, ws, project, today, me } = await setup(server);
    const memberJar = await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    const memberId = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar: memberJar })).data.user.id;
    const task = await createTask(server, jar, project.id, { title: "Delivery", dueOn: today, assigneeId: me });
    await login(page, server.baseURL);
    await page.goto(url + "&view=list");
    await page.click("[data-task-row=" + task.id + "] [data-list-open-task]");
    await page.locator("[data-pane-group=fields] > summary").click();
    await page.fill("[data-task-pane-estimate]", "12");
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.estimateHours).toBe(12);
    await page.goto(url + "&view=portfolios&workload=this_week");
    await page.check("[data-distribute]");
    await page.reload();
    await expect(page.locator("[data-distribute]")).toBeChecked();
    await page.click("[data-workload-member=" + me + "]");
    const move = page.locator("[data-reassign=" + task.id + "]");
    await move.click();
    await page.selectOption("[data-plan-input=assignee]", memberId);
    await expect(page.locator("[data-plan-preview]")).toContainText("12 → 0");
    await expect(page.locator("[data-plan-preview]")).toContainText("0 → 12");
    await page.keyboard.press("Escape");
    const original = (await getTask(server, jar, task.id)).task!;
    expect(original.assigneeId).toBe(me);
    await move.click();
    await page.selectOption("[data-plan-input=assignee]", memberId);
    const patch = await api(server.baseURL, "/api/v1/tasks/" + task.id,
      { method: "PATCH", jar, json: { expectedVersion: original.version, title: "Other tab" } });
    expect(patch.status).toBe(200);
    await page.click("[data-plan-action=apply]");
    await expect(page.locator(".prood-planning [role=status]")).not.toBeEmpty();
    expect((await getTask(server, jar, task.id)).task?.assigneeId).toBe(me);
    await page.keyboard.press("Escape");
    await expect(page.locator("#workload-task-" + task.id)).toHaveText("Other tab");
    await move.click();
    await page.selectOption("[data-plan-input=assignee]", memberId);
    await page.click("[data-plan-action=apply]");
    await expect(page.locator(".prood-planning")).toHaveCount(0);
    expect((await getTask(server, jar, task.id)).task).toMatchObject({
      title: "Other tab", assigneeId: memberId, estimateHours: 12, dueOn: today,
    });
  } finally { await server.close(); }
});

test("weekly drafts, comparisons and an internal request with required description", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, url } = await setup(server);
    await login(page, server.baseURL);
    await page.goto(url + "&view=list");
    const open = async () => {
      await page.click("[data-project-actions=" + project.id + "]");
      await page.click("[data-header-reports]");
    };
    await open();
    const progress = page.locator("[data-plan-input=progress]");
    await progress.fill("Initial research");
    await page.click("[data-plan-action=draft]");
    await expect(page.locator(".prood-planning [role=status]")).not.toBeEmpty();
    await page.keyboard.press("Escape");
    await open();
    await expect(progress).toHaveValue("Initial research");
    await page.click("[data-plan-action=publish]");
    await expect(page.locator("[data-published-report]")).toHaveCount(1);
    await page.locator(".prood-planning summary").first().click();
    await progress.fill("Testing on Friday");
    await page.click("[data-plan-action=publish]");
    await expect(page.locator("[data-published-report]")).toHaveCount(2);
    await expect(page.locator("[data-published-report]").first()).toContainText("Testing on Friday");
    await page.click("[data-request-config] summary");
    await page.fill("[data-plan-input=name]", "Studio intake");
    await page.check("[data-plan-input=descriptionRequired]");
    await page.click("[data-plan-action=form]");
    await expect(page.locator("[data-plan-action=stop]")).toHaveCount(1);
    await page.goto(url + "&view=home");
    await page.setViewportSize({ width: 375, height: 812 });
    await page.click("[data-home-request]");
    await page.fill("[data-plan-input=title]", "Request via form");
    await page.click("[data-plan-action=request]");
    await expect(page.locator("[data-plan-input=description]")).toBeFocused();
    await page.fill("[data-plan-input=description]", "Please investigate");
    await page.click("[data-plan-action=request]");
    await expect(page.locator("[data-plan-action=request]")).toHaveCount(0);
    const list = await api<{ tasks: { title: string }[] }>(server.baseURL, "/api/v1/projects/" + project.id + "/tasks", { jar });
    expect(list.data.tasks.map(t => t.title)).toEqual(["Request via form"]);
  } finally { await server.close(); }
});

test("a revoked project membership blocks a pending reassignment and refreshes workload", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, ws, me, today } = await setup(server);
    const memberJar = await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    const memberId = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar: memberJar })).data.user.id;
    const project = await createProject(server, jar, ws.id, "Private intake", "private");
    const members = "/api/v1/projects/" + project.id + "/members";
    const added = await api<ProjectMemberResponse>(server.baseURL, members, { method: "POST", jar,
      json: { userId: memberId, role: "member" } });
    expect(added.status).toBe(201);
    if (!added.data.member.membershipVersion) throw new Error("Missing project membership version");
    const task = await createTask(server, jar, project.id, { title: "Confidential", assigneeId: memberId, dueOn: today });
    const session = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email: MEMBER_EMAIL, password: USER_PASSWORD },
    });
    expect(session.ok()).toBe(true);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&view=portfolios&workload=this_week");
    await page.click("[data-workload-member=" + memberId + "]");
    await page.click("[data-reassign=" + task.id + "]");
    await page.selectOption("[data-plan-input=assignee]", me);
    const revoked = await api(server.baseURL, members + "/" + memberId +
      "?expectedMembershipVersion=" + encodeURIComponent(added.data.member.membershipVersion), { method: "DELETE", jar });
    expect(revoked.status).toBe(200);
    const reload = page.waitForResponse(r => r.url().includes("/workload?") && r.url().includes("detailUserId"));
    await page.click("[data-plan-action=apply]");
    await reload;
    await expect(page.locator(".prood-planning [role=status]")).not.toBeEmpty();
    await expect(page.locator("#workload-task-" + task.id)).toHaveCount(0);
    expect((await getTask(server, jar, task.id)).task?.assigneeId).toBe(memberId);
  } finally { await server.close(); }
});
