import { expect, test, type Page } from "@playwright/test";
import { newInvestmentPlan } from "@prood/domain";
import type { MeResponse, PortfolioResponse, InvestmentWorkflowResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace,
  inviteUser, startE2EServer, getTask, patchTask,
} from "./helpers.js";

const flow = (page: Page,key: string) => page.locator('[data-flow="' + key + '"]');

test("review and decide from the personal queue, then track delivery against the approved version", async ({page,browser})=>{
  let offset = 0;
  const server = await startE2EServer({now: () => new Date(Date.now() + offset)});
  const reviewer = await browser.newPage();
  const approver = await browser.newPage();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server,jar,"制作チーム","studio");
    const project = await createProject(server,jar,ws.id,"基盤整備");
    const root = "/api/v1/workspaces/" + ws.id;
    const portfolio = (await api<PortfolioResponse>(server.baseURL,root + "/portfolios",{
      jar,method:"POST",json:{name:"事業戦略",projectIds:[project.id]},
    })).data.portfolio;
    const reviewEmail = "review@example.com", decisionEmail = "decision@example.com";
    const me = async (session: typeof jar) => (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:session})).data.user.id;
    const r = await me(await inviteUser(server,jar,ws.id,reviewEmail,"member"));
    const a = await me(await inviteUser(server,jar,ws.id,decisionEmail,"member"));
    const now = new Date();
    const start = new Date(now.getFullYear(),Math.floor(now.getMonth()/3)*3-3,1);
    const quarter = start.getFullYear() + "-Q" + (Math.floor(start.getMonth()/3)+1);
    const month = start.getFullYear() + "-" + String(start.getMonth()+1).padStart(2,"0");
    const work = await createTask(server,jar,project.id,{title:"公開確認",assigneeId:r,startOn:month+"-02",dueOn:month+"-18",estimateHours:32});
    let id = 0;
    const plan = newInvestmentPlan(await me(jar),()=>String(++id));
    plan.budget = 10000000;
    plan.readers = [r,a];
    plan.recommended = "2";
    plan.rationale = "基盤を共通化し、導入期間を短縮する";
    plan.roles.push({name:"開発",capacity:[20,20,20]});
    plan.items.push({id:"one",name:"導入支援",fixed:false,cost:4000000,benefit:"初期設定の効率化",proposer:"",
      days:[[5,10,0]],projectId:null},{id:"two",name:"共通基盤",fixed:true,cost:2500000,benefit:"保守費用削減",
      proposer:"",days:[[2,3,4]],projectId:project.id});
    plan.items.push({id:"extra",name:"分析の自動化",fixed:false,cost:5000000,benefit:"月40時間の集計削減",proposer:"",
      days:[[14,3,2]],projectId:null});
    plan.items.push({id:"unknown",name:"追加研修",fixed:false,cost:null,benefit:"習熟支援",proposer:"",
      days:[[0,0,0]],projectId:null});
    plan.scenarios[1]!.selected=["one"];
    plan.scenarios[2]!.selected=["one","extra","unknown"];
    const endpoint = root + "/portfolios/" + portfolio.id + "/investments/" + quarter;
    expect((await api(server.baseURL,endpoint,{jar,method:"PUT",json:{revision:0,plan}})).status).toBe(200);
    async function login(target:Page,email:string,password=USER_PASSWORD) {
      expect((await target.request.post(server.baseURL + "/api/auth/sign-in/email",{
        headers:{origin:server.baseURL},data:{email,password},
      })).ok()).toBe(true);
    }
    const base = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
    const url = base + "&view=portfolios&portfolio=" + portfolio.id;
    await login(page,ADMIN_EMAIL,ADMIN_PASSWORD);
    await login(reviewer,reviewEmail);
    await login(approver,decisionEmail);
    const open = async () => {
      await page.goto(url);
      await page.click("[data-pf-investment]");
      await page.click("[data-inv=prev]");
      await expect(page.locator("[data-inv=history]")).toHaveValue("1");
      await page.click("[data-inv=workflow]");
    };
    // Legacy totals are undated. A member can log time without accessing portfolio costs.
    expect((await patchTask(server,jar,work.id,{expectedVersion:work.version,actualHours:3})).status).toBe(200);
    await reviewer.goto(base+"&view=list&task="+work.id);
    await reviewer.click("[data-pane-group=related] > summary");
    await reviewer.click("[data-work-add]");
    await expect(reviewer.locator("[data-work-date]")).not.toHaveValue("");
    await reviewer.fill("[data-work-date]",month+"-11");
    await reviewer.fill("[data-work-hours]","6");
    const sent = reviewer.waitForRequest(req=>req.url().endsWith("/tasks/"+work.id) && req.method()==="PATCH");
    await reviewer.click("[data-work-submit]");
    await expect(reviewer.locator("[data-task-pane-actual]")).toHaveValue("9");
    const payload = (await sent).postDataJSON();
    expect(Object.keys(payload.workLog).sort()).toEqual(["date","hours","id"]);
    const current = (await getTask(server,jar,work.id)).task!;
    expect(current).toMatchObject({actualHours:9,loggedHours:6});
    expect((await patchTask(server,jar,work.id,{...payload,expectedVersion:current.version})).status).toBe(409);
    expect((await patchTask(server,jar,work.id,{expectedVersion:current.version,actualHours:1})).status).toBe(400);
    await open();
    await flow(page,"reviewer").selectOption(r);
    await flow(page,"approver").selectOption(a);
    await flow(page,"submit").click();
    await expect(flow(page,"withdraw")).toBeVisible();
    await reviewer.goto(base + "&view=inbox");
    const review = reviewer.locator("[data-investment-notice=review]");
    await expect(review).toBeVisible();
    await expect(reviewer.locator(".prood-inbox-notifications")).toContainText("Task assigned");
    await expect(reviewer.locator(".prood-inbox-notifications")).toContainText("公開確認");
    await reviewer.click("[data-inbox-filter=unread]");
    await expect(review).toHaveCount(0);
    await reviewer.click("[data-inbox-filter=approvals]");
    await review.click();
    await expect(reviewer.locator(".wf-panel")).toContainText(plan.rationale);
    await reviewer.goBack();
    await expect(review).toBeFocused();
    await expect(reviewer).toHaveURL(/inboxFilter=approvals/);
    await review.click();
    await flow(reviewer,"review").click();
    await expect(flow(reviewer,"review")).toHaveCount(0);
    await approver.goto(base + "&view=home");
    await expect(approver.locator("[data-workbench-kpi=approvals] .prood-home-kpi-value")).toHaveText("1");
    await approver.click("[data-investment-notice=decision]");
    await expect(approver.locator(".wf-option")).toHaveCount(3);
    await expect(flow(approver,"scenario")).toHaveValue("2");
    await flow(approver,"reason").fill("投資効果を確認");
    await approver.locator('[data-option="3"]').click();
    await expect(flow(approver,"reason")).toHaveValue("");
    await flow(approver,"reason").fill("追加枠の検討");
    let warning = "";
    approver.once("dialog",message=>{warning=message.message();void message.dismiss();});
    await flow(approver,"approve").click();
    expect(warning).toContain("1,500,000");
    expect(warning).toContain("1 person-day");
    expect(warning).toContain("追加研修");
    await flow(approver,"scenario").selectOption("2");
    await expect(flow(approver,"reason")).toHaveValue("投資効果を確認");
    approver.once("dialog",message=>void message.accept());
    await flow(approver,"approve").click();
    await expect(flow(approver,"roadmap")).toBeVisible();
    await open();
    const click = (key:string)=>flow(page,key).first().click();
    const fill = (key:string,value:string)=>flow(page,key).first().fill(value);
    await click("roadmap");
    await expect(page.locator(".wf-live")).toHaveCount(1);
    await fill("start",month+"-05");
    await fill("end",month+"-23");
    await fill("milestone","初回導入");
    await fill("milestoneOn",month+"-21");
    await click("schedule");
    for (const bar of [".wf-plan",".wf-live"]) {
      await expect.poll(()=>page.locator(bar).evaluate(node=>node.clientWidth)).toBeGreaterThan(50);
    }
    page.once("dialog",message=>void message.accept());
    await click("convert");
    await expect(flow(page,"convert")).toHaveCount(0);
    const approved = (await api<InvestmentWorkflowResponse>(server.baseURL,endpoint+"/workflow",{jar})).data;
    const target = approved.flow!.links[0]!.project;
    const placed = await api<{changed:boolean}>(server.baseURL,"/api/v1/tasks/"+work.id+"/placements",{
      jar,method:"POST",json:{action:"add",projectId:target,sectionId:null,expectedVersion:current.version},
    });
    expect(placed.data.changed).toBe(true);
    const aggregate = (await api<InvestmentWorkflowResponse>(server.baseURL,endpoint+"/workflow",{jar})).data;
    expect(aggregate.projects.reduce((sum,p)=>sum+p.monthlyHours[0]!,0)).toBe(6);
    expect(aggregate.projects.reduce((sum,p)=>sum+p.undatedHours,0)).toBe(3);
    await click("actuals");
    await expect(page.locator(".wf-table")).toContainText("0.75");
    await expect(page.locator(".wf-panel")).toContainText("3 h");
    await fill("date",month+"-10");
    await flow(page,"role").selectOption("0");
    await fill("hours","4");
    await fill("cost","75000");
    await click("log");
    await expect(page.locator(".wf-table")).toContainText("7 / 0.5");
    await expect(page.locator(".wf-table")).toContainText("1.25");
    await click("editLog");
    await fill("correctCost","90000");
    await fill("correction","外注費の訂正");
    await click("correctLog");
    await expect(page.locator("[data-cost-history]")).toContainText("外注費の訂正");
    await fill("forecast","4100000");
    await click("forecastSave");
    await expect(flow(page,"forecastReason")).toBeVisible();
    await fill("forecast","4200000");
    await fill("forecastReason","追加見積");
    await click("forecastSave");
    await expect(page.locator("[data-cost-history]")).toContainText("追加見積");
    await flow(page,"forecast").nth(1).fill("2500000");
    await flow(page,"forecastSave").nth(1).click();
    await expect(page.locator("[data-cost-summary]")).toContainText("6,700,000");
    await expect(page.locator("[data-cost-summary]")).toContainText("+¥200,000");
    await click("goals");
    await fill("goal","導入までの日数");
    await fill("unit","日");
    await fill("target","5");
    await click("goalSave");
    await expect(flow(page,"cancel")).toHaveCount(0);
    await fill("lateDays","1");
    await fill("milestoneDays","1");
    await click("rules");
    await expect(flow(page,"cancel")).toHaveCount(0);
    offset = 2 * 86400000;
    await page.goto(base + "&view=home");
    const late = page.locator("[data-investment-notice=late]").filter({hasText:"基盤整備"});
    await late.click();
    await expect(page.locator(".prood-planning")).toHaveAttribute("aria-label", /基盤整備/);
    await expect(page.locator("[data-plan-input=health]")).toBeVisible();
    await page.reload();
    await expect(page.locator("[data-plan-input=health]")).toBeVisible();
    await page.goBack();
    await expect(late).toBeFocused();
    const notice = page.locator("[data-investment-notice=milestone]");
    await notice.click();
    await expect(page.locator("[data-roadmap-item=one].wf-target")).toBeVisible();
    await expect(page).toHaveURL(/investment=/);
    await page.reload();
    await expect(page.locator("[data-roadmap-item=one].wf-target")).toBeVisible();
    await page.goBack();
    await expect(page.locator(".inv-dialog")).toHaveCount(0);
    await expect(notice).toBeFocused();
    await notice.click();
    await expect(flow(page,"roadmap")).toHaveAttribute("aria-pressed","true");
    await click("goals");
    await expect(flow(page,"goal").first()).toHaveValue("導入までの日数");
    await click("actuals");
    await expect(page.locator(".wf-table")).toContainText("7 / 0.5");
    await click("roadmap");
    await expect(flow(page,"convert")).toHaveCount(0);
    await expect(flow(page,"milestone").first()).toHaveValue("初回導入");
    // Edits must also update the adopted quarter, without changing the legacy 3h.
    const workUrl = "/api/v1/tasks/"+work.id+"?workLogs=true";
    const readHours = async () => (await api<InvestmentWorkflowResponse>(server.baseURL,endpoint+"/workflow",{jar})).data.projects;
    const other = await approver.request.get(server.baseURL+workUrl);
    const latest = await other.json();
    expect(latest.workLogDetails.entries).toEqual([]);
    const idFromOwner = payload.workLog.id;
    expect((await approver.request.patch(server.baseURL+"/api/v1/tasks/"+work.id,{
      headers:{origin:server.baseURL},data:{expectedVersion:latest.task.version,workLog:{id:idFromOwner,action:"cancel",reason:"unauthorized"}},
    })).status()).toBe(404);
    await reviewer.goto(base+"&view=list&task="+work.id);
    await reviewer.click("[data-pane-group=related] > summary");
    await reviewer.click("[data-work-details]");
    await reviewer.click("[data-work-edit]");
    await reviewer.fill("[data-work-hours]","2.25");
    await reviewer.click("[data-work-save]");
    await expect(reviewer.locator("[data-work-reason]")).toBeFocused();
    await reviewer.fill("[data-work-reason]","Entered twice");
    await reviewer.click("[data-work-save]");
    await expect(reviewer.locator("[data-task-pane-actual]")).toHaveValue("5.25");
    expect((await readHours()).reduce((sum,p)=>sum+p.monthlyHours[0]!,0)).toBe(2.25);
    const manager = await browser.newPage();
    try {
      await login(manager,ADMIN_EMAIL,ADMIN_PASSWORD);
      await manager.goto(base+"&view=list&task="+work.id);
      await manager.click("[data-pane-group=related] > summary");
      await manager.click("[data-work-details]");
      await expect(manager.locator(".work-history")).toContainText("Entered twice");
      await manager.click("[data-work-edit]");
      await manager.fill("[data-work-reason]","Cancelled by manager");
      manager.once("dialog",message=>void message.accept());
      await manager.click("[data-work-void]");
      await expect(manager.locator("[data-task-pane-actual]")).toHaveValue("3");
      await manager.click("[data-work-details]");
      await expect(manager.locator(".work-history")).toContainText("Cancelled by manager");
      await expect(manager.locator("[data-work-edit]")).toHaveCount(0);
    } finally { await manager.close(); }
    const finalHours = await readHours();
    expect(finalHours.reduce((sum,p)=>sum+p.monthlyHours[0]!,0)).toBe(0);
    expect(finalHours.reduce((sum,p)=>sum+p.undatedHours,0)).toBe(3);
    await click("create-task");
    await expect(page.locator("[data-quick-destination] option:checked")).toHaveText("導入支援");
    await page.keyboard.press("Escape");
    await page.goto(url);
    await page.click(".pf-admin summary");
    await expect(page.locator("[data-pf-protected]")).toBeVisible();
    await expect(page.locator(".pf-admin .prood-btn-danger")).toHaveCount(0);
    page.once("dialog",message=>void message.accept());
    await page.click("[data-pf-archive]");
    await page.click("[data-pf-archives] summary");
    await page.click("[data-pf-history]");
    await page.click("[data-inv=prev]");
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await page.click("[data-inv=workflow]");
    await click("roadmap");
    await expect(flow(page,"schedule")).toHaveCount(0);
    await expect(page.locator(".wf-panel")).toContainText("初回導入");
    await page.click("[data-inv=close]");
    await page.click("[data-pf-restore]");
    await expect(page.locator("[data-pf-investment]")).toBeVisible();
  } finally {
    await reviewer.close();
    await approver.close();
    await server.close();
  }
});
