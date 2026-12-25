import { addDaysToIsoDate } from "@prood/domain";
import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse, PortfolioResponse, PersonalListsResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD,
  api, bootstrapAdmin, createProject, createTask, createWorkspace, getTask, patchTask, startE2EServer,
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
  const second = await createProject(server, jar, ws.id, "Research");
  const portfolio = async (name: string, projectIds: string[]) =>
    (await api<PortfolioResponse>(server.baseURL, wsUrl + "/portfolios", { jar, method: "POST", json: { name, projectIds } })).data.portfolio;
  const all = await portfolio("All projects", [project.id, second.id]);
  const focus = await portfolio("Priority projects", [project.id]);
  const lists = async () => (await api<PersonalListsResponse>(server.baseURL, wsUrl + "/me/personal-lists", { jar })).data.lists!;
  return { jar, project, second, all, focus, me, today, lists, url, overview: url + "&view=portfolios" };
}

test("portfolio, allocation, period and subtasks survive reload and history; the home pin opens its own scope", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, second, focus, me, today, overview } = await setup(server);
    for (const p of [project, second]) await createTask(server, jar, p.id, { title: p.name, assigneeId: me, dueOn: today, estimateHours: 6 });
    await login(page, server.baseURL);
    await page.goto(overview);
    await page.click("[data-portfolio-id=" + focus.id + "]");
    await page.click("[data-pf-pin]");
    await page.locator(".prood-portfolios-detail-toolbar input").uncheck();
    await page.click('[data-testid="portfolios-tab-workload"]');
    const scope = page.locator("#prood-workload-scope-select");
    await expect(scope).toHaveValue(focus.id);
    await page.check("[data-distribute]");
    await page.click("#workload-period-next_week");
    await page.reload();
    await expect(scope).toHaveValue(focus.id);
    await expect(page.locator("[data-distribute]")).toBeChecked();
    await expect(page.locator(".prood-workload-controls input").first()).not.toBeChecked();
    await expect(page.locator("#workload-period-next_week")).toHaveAttribute("aria-pressed","true");
    await scope.selectOption("");
    await page.goBack();
    await expect(scope).toHaveValue(focus.id);
    await page.click("[data-nav-view=home]");
    await expect(page.locator("[data-pf-home]")).toContainText(focus.name);
    await page.click("[data-pf-home]");
    await expect(page.getByTestId("portfolio-rollup-table").locator("tbody tr")).toHaveCount(1);
    await expect(page).toHaveURL(new RegExp("portfolio=" + focus.id));
  } finally { await server.close(); }
});

test("rollup drill-down follows native ownership, returns to the focused task and reconciles completion", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, second, all, today, overview } = await setup(server);
    const old = addDaysToIsoDate(today,-1);
    const one = await createTask(server, jar, project.id, { title:"Review", dueOn:old });
    await createTask(server, jar, second.id, { title:"Another", dueOn:old });
    expect((await api(server.baseURL, "/api/v1/tasks/" + one.id + "/placements", { jar, method:"POST",
      json:{ action:"add", projectId:second.id, sectionId:null, expectedVersion:one.version } })).status).toBe(200);
    const done = await createTask(server, jar, project.id, { title:"Published" });
    await patchTask(server, jar, done.id, { completedAt:new Date().toISOString(), expectedVersion:done.version });
    const launch = await createTask(server, jar, project.id, { title:"Launch gate", taskKind:"milestone", dueOn:today });
    await login(page, server.baseURL);
    await page.goto(overview + "&portfolio=" + all.id);
    const stats = page.locator(".pf-kpis");
    await expect(stats).toContainText("25%");
    await page.click("[data-pf-toggle]");
    await expect(stats).toContainText("0%");
    await expect(page.locator("[data-pf-action=milestone]")).toContainText(launch.title);
    await stats.locator("[data-pf-metric=overdue]").click();
    await expect(page.locator("[data-pf-task]")).toHaveCount(2);
    const target = page.locator("[data-pf-task=" + one.id + "]");
    await target.click();
    await page.click("[data-task-pane-close]");
    await expect(target).toBeFocused();
    await page.keyboard.press("Escape");
    const metric = page.locator("tr[data-project-id=" + project.id + "] [data-pf-metric=overdue]");
    await metric.click();
    await expect(page.locator("[data-pf-task]")).toHaveCount(1);
    await target.click();
    await page.click("[data-task-pane-complete-toggle]");
    await expect.poll(async () => (await getTask(server, jar, one.id)).task?.completedAt).toBeTruthy();
    await page.click("[data-task-pane-close]");
    await expect(page.locator("[data-pf-detail]")).toContainText("No matching");
    await page.keyboard.press("Escape");
    await expect(metric).toBeDisabled();
    await expect(stats.locator("[data-pf-metric=overdue]")).toHaveAccessibleName("Overdue open 1");
    const completed = (await getTask(server, jar, one.id)).task!;
    await patchTask(server, jar, one.id, { completedAt: null, expectedVersion: completed.version });
    await page.reload();
    await expect(stats.locator("[data-pf-metric=overdue]")).toHaveAccessibleName("Overdue open 2");
    await metric.click();
    await expect(target).toBeVisible();
  } finally { await server.close(); }
});

test("review distinguishes risk from status, saves the lead, filters, and a private cross-project draft", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, second, all, me, lists, overview } = await setup(server);
    for (const p of [project,second]) {
      for (const [revision,health] of [p === project ? "on_track" : "on_hold","at_risk"].entries()) {
        const response = await api(server.baseURL, "/api/v1/projects/" + p.id + "/planning", { jar, method:"PUT",
          json:{ action:"publish", revision, health, progress:"Launch approved", concerns:"Budget", next:"Decision" } });
        expect(response.status).toBe(200);
      }
    }
    await login(page, server.baseURL);
    await page.goto(overview + "&portfolio=" + all.id);
    const row = page.locator("tr[data-project-id=" + project.id + "]");
    await expect(row.getByText("Risk increased", { exact:true })).toHaveCount(1);
    await row.locator("[data-pf-action=apply]").click();
    await expect(page.locator("dialog[open] button[type=submit]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(row.locator(".pf-diff").first()).toBeVisible();
    await row.locator("[data-pf-action=apply]").click();
    await page.click("dialog[open] button[type=submit]");
    await expect(row.locator("[data-pf-action=apply]")).toHaveCount(0);
    await row.locator("[data-pf-action=profile]").click();
    await page.selectOption("[data-pf-input=lead]",me);
    await page.selectOption("[data-pf-input=priority]","high");
    await page.click("dialog[open] button[type=submit]");
    await expect(row.locator(".pf-rank")).toHaveText("High");
    await page.click(".pf-filters summary");
    await page.selectOption("#pf-lead",me);
    await page.selectOption("#pf-sort","priority");
    await page.uncheck("[data-pf-column=counts]");
    await page.click("[data-pf-action=save]");
    await expect.poll(async()=> (await lists()).some(l=>l.kind === "pf-views")).toBe(true);
    await page.reload();
    await expect(page.locator(".pf-table tbody tr")).toHaveCount(1);
    await row.locator("[data-pf-project-item]").click();
    const pane = page.locator(".pf-item-pane");
    await expect(pane).toContainText("E2E Admin");
    await expect(pane).toContainText("No linked investment");
    await expect(pane.locator("[data-item-action=next]")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(pane).toHaveCount(0);
    await expect(page.locator("#pf-sort")).toHaveValue("priority");
    await expect(page.locator("[data-pf-column=counts]")).not.toBeChecked();
    await page.click("[data-pf-weekly]");
    await expect(page.locator("[data-pf-include]")).toHaveCount(2);
    await page.check("[data-pf-include=" + project.id + "]");
    await expect(page.locator(".pf-sources").first()).toContainText("Launch approved");
    await page.fill("[data-pf-note=decisions]","Confirm scope");
    await page.click("dialog[open] button[type=submit]");
    await expect.poll(async()=> (await lists()).some(l=>l.kind === "pf-drafts")).toBe(true);
    expect(JSON.stringify(await lists())).not.toContain("Launch approved");
    await page.reload();
    await page.click("[data-pf-weekly]");
    await expect(page.locator("[data-pf-note=decisions]")).toHaveValue("Confirm scope");
    await expect(page.locator("[data-pf-include=" + project.id + "]")).toBeChecked();
  } finally { await server.close(); }
});

test("project-side membership editor, portfolio settings and compact layout", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { second, focus, overview, url, me } = await setup(server);
    await login(page, server.baseURL);
    await page.goto(url.replace(/project=[^&]+/, "project=" + second.id) + "&view=list");
    await page.click("[data-project-actions=" + second.id + "]");
    await page.click("[data-header-portfolios]");
    await page.check("[data-pf-link=" + focus.id + "]");
    await page.click("dialog[open] button[type=submit]");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page.goto(overview + "&portfolio=" + focus.id);
    await expect(page.locator(".pf-table tbody tr")).toHaveCount(2);
    await page.click(".pf-admin summary");
    await page.click("[data-pf-edit]");
    await page.fill("[data-pf-input=name]","Quarterly review");
    await page.selectOption("[data-pf-input=owner]", me);
    await page.click("dialog[open] button[type=submit]");
    await expect(page.locator(".prood-portfolios-detail-title")).toHaveText("Quarterly review");
    await expect(page.locator(".pf-admin small")).toContainText("E2E Admin");
    await page.setViewportSize({width:390,height:844});
    await page.reload();
    await expect(page.locator(".pf-table tbody tr").first()).toBeInViewport();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
  } finally { await server.close(); }
});
