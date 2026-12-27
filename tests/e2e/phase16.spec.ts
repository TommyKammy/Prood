import { expect, test } from "@playwright/test";
import type { MeResponse, PortfolioResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, api, bootstrapAdmin, createProject, createTask,
  createWorkspace, getTask, inviteUser, patchTask, startE2EServer,
} from "./helpers.js";

test("list schedule changes keep the selection, distinguish undated work and reject stale previews", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Studio", "studio");
    const project = await createProject(server, jar, ws.id, "Launch");
    const task = await createTask(server, jar, project.id, { title: "Design", startOn: "2026-06-07", dueOn: "2026-06-11" });
    const undated = await createTask(server, jar, project.id, { title: "Review", parentTaskId:task.id });
    const blocked = await createTask(server, jar, project.id, { title:"Launch",dueOn:"2026-06-12" });
    expect((await api(server.baseURL,"/api/v1/tasks/"+task.id+"/dependencies", {
      jar,method:"POST",json:{type:"blocks",expectedVersion: task.version, targetTaskId:blocked.id},
    })).status).toBe(201);
    const get = async (id:string) => (await getTask(server, jar, id)).task!;
    const base = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
    expect((await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    })).ok()).toBe(true);
    await page.goto(base + "&view=list");
    const grip = page.locator("[data-list-grip]");
    await expect(grip).toHaveCount(3);
    await page.locator("[data-task-row="+task.id+"] [data-list-grip]").click();
    await page.locator("[data-task-row="+undated.id+"] [data-list-grip]").click({ modifiers:["ControlOrMeta"] });
    const open = page.locator("[data-bulk-schedule]");
    const apply = page.locator("[data-shift-apply]");
    await open.click();
    await expect(page.locator("[data-shift-task="+undated.id+"]")).toContainText("skipped");
    await expect(page.locator("[data-shift-task="+undated.id+"]")).toContainText("Parent and subtask");
    await expect(page.locator("[data-shift-task="+task.id+"]")).toContainText("Dependency dates overlap");
    await expect(page.locator("[data-shift-task="+task.id+"]")).toContainText("2026-06-10 – 2026-06-14");
    await apply.click();
    await expect(open).toBeFocused();
    await expect(page.locator("[data-task-row].is-selected")).toHaveCount(2);
    expect(await get(task.id)).toMatchObject({ startOn:"2026-06-10",dueOn:"2026-06-14" });
    expect((await get(undated.id)).dueOn).toBeNull();
    expect((await get(blocked.id)).dueOn).toBe("2026-06-12");
    await open.click();
    await page.selectOption("[data-schedule-mode]","same");
    await page.fill("[data-same-due]","2026-06-01");
    await expect(apply).toBeDisabled();
    await page.fill("[data-same-due]","2026-07-30");
    await apply.click();
    await expect(open).toBeFocused();
    for (const id of [task.id,undated.id]) expect((await get(id)).dueOn).toBe("2026-07-30");
    await open.click();
    await expect(apply).toBeEnabled();
    const latest = await get(task.id);
    expect((await patchTask(server,jar,task.id,{expectedVersion:latest.version,title:"Remote"})).status).toBe(200);
    await apply.click();
    await expect(page.locator(".shift-dialog [role=status]")).not.toContainText("Only selected");
    expect((await get(undated.id)).dueOn).toBe("2026-07-30");
  } finally { await server.close(); }
});

test("reassignment compares portfolio and visible load for the same period", async ({page})=>{
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server,jar,"Studio","studio");
    const project = await createProject(server,jar,ws.id,"Launch");
    const other = await createProject(server,jar,ws.id,"Support");
    const member = await inviteUser(server,jar,ws.id,MEMBER_EMAIL,"member");
    const me = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar})).data.user.id;
    const target = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:member})).data.user.id;
    const {portfolio} = (await api<PortfolioResponse>(server.baseURL,"/api/v1/workspaces/"+ws.id+"/portfolios",{
      jar, method:"POST",json:{name:"Strategy",projectIds:[project.id]},
    })).data;
    const task = await createTask(server,jar,project.id,{title:"Delivery",assigneeId:me,estimateHours:6});
    await createTask(server,jar,other.id,{title:"Backlog",assigneeId:target,estimateHours:12});
    expect((await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    })).ok()).toBe(true);
    await page.goto(server.baseURL+"/?workspace="+ws.id+"&project="+project.id+"&view=portfolios&workload=all&portfolio="+portfolio.id);
    await expect(page.locator("#prood-workload-scope-select")).toHaveValue(portfolio.id);
    await page.click("[data-workload-member="+me+"]");
    await page.click("[data-reassign="+task.id+"]");
    await page.selectOption("[data-plan-input=assignee]",target);
    await expect(page.locator("[data-load-scope=portfolio]").first()).toContainText("0 → 6");
    await expect(page.locator("[data-load-scope=visible]").first()).toContainText("12 → 18");
    await page.keyboard.press("Escape");
    expect((await getTask(server,jar,task.id)).task?.assigneeId).toBe(me);
  } finally { await server.close(); }
});
