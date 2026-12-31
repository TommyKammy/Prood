import { addDaysToIsoDate } from "@prood/domain";
import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse, PlanningResponse, ProjectSectionResponse, CustomFieldDefinitionResponse, TaskListResponse, RequestForm } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, inviteUser,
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
  return { jar, ws, project, url, me, today };
}

test("week widget counts timestamps once across projects, supports reload and removes reopened tasks", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, me, url, today, ws } = await setup(server);
    const other = await createProject(server, jar, ws.id, "Marketing");
    const old = await createTask(server, jar, project.id, { title: "Last week's deadline", assigneeId: me,
      dueOn: addDaysToIsoDate(today, -8) });
    const done = await patchTask(server, jar, old.id, { completedAt: new Date().toISOString(), expectedVersion: old.version });
    expect((await api(server.baseURL, "/api/v1/tasks/" + old.id + "/placements", { jar, method: "POST",
      json: { projectId: other.id, sectionId: null, action: "add", expectedVersion: done.task!.version } })).status).toBe(200);
    await createTask(server, jar, project.id, { title: "Next week", assigneeId: me, dueOn: addDaysToIsoDate(today, 8) });
    await createTask(server, jar, project.id, { title: "Status only", assigneeId: me,
      statusId: project.statuses.find(s => s.category === "done")!.id });
    await login(page, server.baseURL);
    await page.goto(url + "&view=home");
    await page.click(".prood-home-settings summary");
    await page.check("[data-widget-toggle=completedWeek]");
    const widget = page.locator("[data-widget=completedWeek] button");
    await expect(widget.locator("strong")).toHaveText("1");
    await widget.click();
    await expect(page).toHaveURL(/myCompletion=completedWeek/);
    await page.reload();
    await expect(page.locator("[data-my-row]")).toHaveCount(1);
    await expect(page.locator("[data-my-row] time")).toHaveAttribute("datetime", today);
    await page.click("[data-my-action=toggle-" + old.id + "]");
    await expect(page.locator("[data-my-row]")).toHaveCount(0);
    await page.goto(url + "&view=home");
    await expect(widget.locator("strong")).toHaveText("0");
  } finally { await server.close(); }
});

test("weekly highlights stay in the draft, link to the original task and exclude linked private tasks", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, ws, project, today, url } = await setup(server);
    const endpoint = "/api/v1/projects/" + project.id + "/planning";
    const privateProject = await createProject(server, jar, ws.id, "Restricted", "private");
    const hidden = await createTask(server, jar, privateProject.id, { title: "Confidential", dueOn: today });
    expect((await api(server.baseURL, "/api/v1/tasks/" + hidden.id + "/placements", { method: "POST", jar,
      json: { action: "add", projectId: project.id, sectionId: null, expectedVersion: hidden.version } })).status).toBe(200);
    const task = await createTask(server, jar, project.id, { title: "Published", dueOn: addDaysToIsoDate(today, -10) });
    const completed = await patchTask(server, jar, task.id, { completedAt: new Date().toISOString(), expectedVersion: task.version });
    expect(completed.status).toBe(200);
    if (!completed.task) throw new Error("Expected the completed task");
    await createTask(server, jar, project.id, { title: "Late", dueOn: addDaysToIsoDate(today, -1) });
    await createTask(server, jar, project.id, { title: "Soon", dueOn: addDaysToIsoDate(today, 2) });
    const reader = await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "viewer");
    await login(page, server.baseURL);
    await page.goto(url + "&view=list");
    await page.click("[data-project-actions=" + project.id + "]");
    await page.click("[data-header-reports]");
    await page.fill("[data-plan-input=progress]", "Launch week");
    await page.click("[data-report-picker] summary");
    const items = page.locator("[data-pick-task]");
    await expect(items).toHaveCount(3);
    await expect(items.first()).toBeVisible();
    expect((await items.first().boundingBox())!.width).toBeLessThanOrEqual(24);
    await expect(page.locator("[data-report-picker]")).not.toContainText(hidden.title);
    for (const item of await items.all()) await item.check();
    await page.click("[data-plan-action=insert]");
    await expect(page.locator("[data-report-task]")).toHaveCount(3);
    await expect(page.locator("[data-plan-input=progress]")).toHaveValue("Launch week");
    await page.click("[data-report-picker] summary");
    await expect(items.first()).toBeDisabled();
    await page.click("[data-plan-action=insert]");
    await page.click("[data-request-config] summary");
    await page.fill("[data-plan-input=name]", "Intake");
    await page.click("[data-plan-action=form]");
    await expect(page.locator("[data-plan-action=stop]")).toHaveCount(1);
    await expect(page.locator("[data-plan-input=progress]")).toHaveValue("Launch week");
    await expect(page.locator("[data-report-task]")).toHaveCount(3);
    await page.click("[data-plan-action=draft]");
    await expect(page.locator(".prood-planning [role=status]")).not.toBeEmpty();
    const read = async () => (await api<PlanningResponse>(server.baseURL, endpoint, { jar: reader })).data;
    expect(await read()).toMatchObject({ published: [] });
    expect((await read()).editor).toBeUndefined();
    await page.click("[data-plan-action=publish]");
    await expect(page.locator("[data-published-report] [data-report-task]")).toHaveCount(3);
    await expect(page.locator("[data-published-report] [data-report-task=" + task.id + "]")).toHaveAttribute("href", new RegExp("task=" + task.id));
    const report = (await read()).published[0]!;
    expect(report.highlights?.map(h => h.section)).toEqual(["progress", "concerns", "next"]);
    expect(JSON.stringify(report)).not.toContain(hidden.id);
    expect((await api(server.baseURL, `/api/v1/tasks/${task.id}?expectedVersion=${completed.task.version}`, { jar, method: "DELETE" })).status).toBe(200);
    expect((await read()).published[0]!.highlights).toHaveLength(2);
  } finally { await server.close(); }
});

test("request length counts labels and separators and resets when the branch changes",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {jar,project,url} = await setup(server);
    const base = "/api/v1/projects/"+project.id;
    const {data:{field}} = await api<CustomFieldDefinitionResponse>(server.baseURL,base+"/custom-fields",{
      jar,method:"POST",json:{name:"Category",fieldType:"single_select",options:[{label:"Copy"},{label:"Art"}]},
    });
    await login(page,server.baseURL);
    await page.goto(url+"&view=list");
    await page.click("[data-project-actions="+project.id+"]");
    await page.click("[data-header-request-form]");
    await page.fill("[data-plan-input=name]","Studio");
    await page.selectOption("[data-plan-input=field]",field.id);
    for (let i=0;i<10;i++) {
      await page.click("[data-plan-action=addQuestion]");
      await page.locator("[data-plan-input=question]").last().fill("Question "+i);
    }
    await page.click("[data-plan-action=form]");
    await expect(page.locator("[data-plan-action=stop]")).toBeVisible();
    await page.goto(url+"&view=home");
    await page.click("[data-home-request]");
    await page.fill("[data-plan-input=title]","Review");
    const type = page.locator("[data-plan-input=requestType]");
    await type.selectOption("Copy");
    const description = page.locator("[data-plan-input=description]");
    await description.fill("x".repeat(4000));
    for (let i=0;i<10;i++) await page.locator("[data-plan-input=answer]").nth(i).fill("y".repeat(400));
    await expect(page.locator("[data-request-length]")).toContainText("131");
    await page.click("[data-plan-action=request]");
    await expect(description).toBeFocused();
    await type.selectOption("Art");
    await expect(page.locator("[data-request-length]")).toContainText("4000");
    await page.click("[data-plan-action=request]");
    await expect(page.locator("[data-plan-action=request]")).toHaveCount(0);
  } finally { await server.close(); }
});

test("request options are public labels only, routes are fixed and submissions are idempotent", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, url, ws } = await setup(server);
    const base = "/api/v1/projects/" + project.id;
    const endpoint = "/api/v1/workspaces/" + ws.id + "/requests";
    const { data: { field } } = await api<CustomFieldDefinitionResponse>(server.baseURL, base + "/custom-fields", {
      jar, method: "POST", json: { name: "Category", fieldType: "single_select", options: [{ label: "Copy" }, { label: "Art" }] },
    });
    const { data: { section } } = await api<ProjectSectionResponse>(server.baseURL, base + "/sections",
      { jar, method: "POST", json: { name: "Intake" } });
    await login(page, server.baseURL);
    await page.goto(url + "&view=list");
    await page.click("[data-project-actions=" + project.id + "]");
    await page.click("[data-header-request-form]");
    await page.fill("[data-plan-input=name]", "Studio");
    await page.selectOption("[data-plan-input=field]", field.id);
    await page.selectOption("[data-plan-input=section]", section.id);
    await page.click("[data-plan-action=addQuestion]");
    await page.fill("[data-plan-input=question]","Copy deadline");
    await page.selectOption("[data-plan-input=answerKind]","date");
    await page.click("[data-plan-action=previewForm]");
    const preview = page.locator(".prood-planning").last();
    await preview.locator("[data-plan-input=requestType]").selectOption("Copy");
    await expect(preview.locator("[data-plan-input=answer]")).toHaveAttribute("type","date");
    await expect(preview).not.toContainText("Intake");
    await expect(preview.locator("[data-plan-action=request]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.click("[data-plan-action=form]");
    await expect(page.locator("[data-plan-action=stop]")).toBeVisible();
    const member = await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    const forms = (await api<{forms: RequestForm[]}>(server.baseURL, endpoint, { jar: member })).data.forms;
    expect(forms[0]!.typeLabels).toEqual(["Copy", "Art"]);
    for (const id of [field.id, project.id, section.id, field.options[0]!.id]) expect(JSON.stringify(forms)).not.toContain(id);
    const submit = (requestType: string) => api(server.baseURL, endpoint, { jar: member, method: "POST", json: {
      title: "Illustration", key: "repeatable-key", token: forms[0]!.token, description: "", dueOn: null, requestType,
    } });
    expect((await submit("Invalid")).status).toBe(400);
    expect((await submit("Copy")).status).toBe(400);
    for (const requestType of ["Art","Copy"]) {
      expect((await api(server.baseURL, endpoint, { jar:member, method:"POST", json:{
        title:"Malformed",key:"wrong-branch-key",token:forms[0]!.token,description:"",dueOn:null,requestType,answers:["not a date"],
      }})).status).toBe(400);
    }
    expect((await submit("Art")).status).toBe(200);
    expect((await submit("Art")).status).toBe(200);
    const tasks = (await api<TaskListResponse>(server.baseURL, base + "/tasks", { jar })).data.tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ sectionId: section.id, customFields: { [field.id]: field.options[1]!.id } });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + "&view=home");
    await page.click("[data-home-request]");
    await expect(page.locator("[data-plan-input=requestType]")).toBeVisible();
    expect(await page.locator("dialog[open]").evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
    await page.fill("[data-plan-input=title]", "Review");
    await page.click("[data-plan-action=request]");
    await expect(page.locator("[data-plan-input=requestType]")).toBeFocused();
    await page.selectOption("[data-plan-input=requestType]", "Copy");
    await page.click("[data-plan-action=request]");
    await expect(page.locator("[data-plan-input=answer]")).toBeFocused();
    await page.selectOption("[data-plan-input=requestType]", "Art");
    await expect(page.locator("[data-plan-input=answer]")).toHaveCount(0);
    await page.selectOption("[data-plan-input=requestType]", "Copy");
    await page.fill("[data-plan-input=answer]", "2027-04-02");
    const submission = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/requests"));
    await page.click("[data-plan-action=request]");
    expect((await submission).postDataJSON().key).toMatch(/^p1\./);
    await expect(page.locator("[data-plan-action=request]")).toHaveCount(0);
    const submitted = (await api<TaskListResponse>(server.baseURL,base+"/tasks",{jar})).data.tasks;
    expect(submitted.find(t=>t.title === "Review")?.description).toBe("Copy deadline: 2027-04-02");
    expect((await api(server.baseURL, base + "/custom-fields/" + field.id, { method: "PATCH", jar,
      json: { name: "Changed", expectedVersion: field.version } })).status).toBe(200);
    expect((await submit("Art")).status).toBe(409);
    expect((await api<{ forms: RequestForm[] }>(server.baseURL, endpoint, { jar: member })).data.forms).toEqual([]);
    expect((await api<PlanningResponse>(server.baseURL, base + "/planning", { jar })).data.editor?.routing?.stale).toBe(true);
  } finally { await server.close(); }
});

test("actual hours preserve zero and estimates across completion; clearing restores missing time", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, me, url, today } = await setup(server);
    const task = await createTask(server, jar, project.id, { title: "Delivery", assigneeId: me, dueOn: today, estimateHours: 4 });
    const open = async () => {
      await page.goto(url + "&view=list&completion=all");
      await page.click("[data-task-row=" + task.id + "] [data-list-open-task]");
      await page.locator("[data-pane-group=fields] > summary").click();
    };
    const actual = page.locator("[data-task-pane-actual]");
    const read = async () => (await getTask(server, jar, task.id)).task!;
    await login(page, server.baseURL);
    await open();
    await expect(actual).toHaveValue("");
    await actual.fill("0");
    await expect(page.locator("#prood-actual-summary")).toContainText("-4");
    await expect.poll(async () => (await read()).actualHours).toBe(0);
    await page.goto(url + "&view=portfolios&workload=this_week");
    await page.click("[data-workload-member=" + me + "]");
    await expect(page.locator("[data-actual-summary=" + task.id + "]")).toContainText("Actual 0h");
    await open();
    await actual.fill("5.25");
    await expect(page.locator("#prood-actual-summary")).toContainText("+1.25");
    await page.click("[data-task-pane-complete-toggle]");
    await expect.poll(async () => (await read()).actualHours).toBe(5.25);
    await open();
    await expect(actual).toHaveValue("5.25");
    expect(await read()).toMatchObject({ estimateHours: 4, completedAt: expect.any(String) });
    await actual.fill("");
    await expect.poll(async () => (await read()).actualHours).toBeUndefined();
    const version = (await read()).version;
    for (const actualHours of [-1, 1.234, 100001]) {
      expect((await patchTask(server, jar, task.id, { actualHours, expectedVersion: version })).status).toBe(400);
    }
  } finally { await server.close(); }
});
