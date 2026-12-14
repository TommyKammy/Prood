import { expect, test, type Page } from "@playwright/test";
import { newInvestmentPlan } from "@prood/domain";
import type { MeResponse, PortfolioResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace,
  inviteUser, startE2EServer,
} from "./helpers.js";

const flow = (page: Page,key: string) => page.locator('[data-flow="' + key + '"]');

test("review and decide from the personal queue, then track delivery against the approved version", async ({page,browser})=>{
  const server = await startE2EServer();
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
    await createTask(server,jar,project.id,{title:"公開確認",startOn:month+"-02",dueOn:month+"-18",estimateHours:32});
    let id = 0;
    const plan = newInvestmentPlan(await me(jar),()=>String(++id));
    plan.budget = 10000000;
    plan.readers = [r,a];
    plan.recommended = "2";
    plan.rationale = "基盤を共通化し、導入期間を短縮する";
    plan.roles.push({name:"開発",capacity:[20,20,20]});
    plan.items.push({id:"one",name:"導入支援",fixed:true,cost:4000000,benefit:"初期設定の効率化",proposer:"",
      days:[[5,10,0]],projectId:null},{id:"two",name:"共通基盤",fixed:true,cost:2500000,benefit:"保守費用削減",
      proposer:"",days:[[2,3,4]],projectId:project.id});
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
    await open();
    await flow(page,"reviewer").selectOption(r);
    await flow(page,"approver").selectOption(a);
    await flow(page,"submit").click();
    await expect(flow(page,"withdraw")).toBeVisible();
    await reviewer.goto(base + "&view=inbox");
    await reviewer.click("[data-investment-notice=review]");
    await expect(reviewer.locator(".wf-panel")).toContainText(plan.rationale);
    await flow(reviewer,"review").click();
    await expect(flow(reviewer,"review")).toHaveCount(0);
    await approver.goto(base + "&view=home");
    await approver.click("[data-investment-notice=decision]");
    await expect(flow(approver,"scenario")).toHaveValue("2");
    await flow(approver,"reason").fill("投資効果を確認");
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
    await click("actuals");
    await fill("date",month+"-10");
    await flow(page,"role").selectOption("0");
    await fill("hours","4");
    await fill("cost","75000");
    await click("log");
    await expect(page.locator(".wf-table")).toContainText("7 / 0.5");
    await click("goals");
    await fill("goal","導入までの日数");
    await fill("unit","日");
    await fill("target","5");
    await click("goalSave");
    await expect(flow(page,"cancel")).toHaveCount(0);
    await fill("milestoneDays","1");
    await click("rules");
    await expect(flow(page,"cancel")).toHaveCount(0);
    await page.goto(base + "&view=home");
    await page.click("[data-investment-notice=milestone]");
    await click("goals");
    await expect(flow(page,"goal").first()).toHaveValue("導入までの日数");
    await click("actuals");
    await expect(page.locator(".wf-table")).toContainText("7 / 0.5");
    await click("roadmap");
    await expect(flow(page,"convert")).toHaveCount(0);
    await expect(flow(page,"milestone").first()).toHaveValue("初回導入");
  } finally {
    await reviewer.close();
    await approver.close();
    await server.close();
  }
});
