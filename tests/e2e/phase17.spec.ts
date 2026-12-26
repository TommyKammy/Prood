import { expect, test } from "@playwright/test";
import { newInvestmentPlan } from "@prood/domain";
import type { MeResponse, PortfolioResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, api, bootstrapAdmin, createProject, createWorkspace, inviteUser, startE2EServer,
} from "./helpers.js";

test("quarterly outlook, scheduled changes, measured outcomes and selective meeting reports", async ({ page, browser }) => {
  const server = await startE2EServer();
  try {
    const owner = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, owner, "Investment", "investment");
    const project = await createProject(server, owner, ws.id, "Planning");
    const root = "/api/v1/workspaces/" + ws.id + "/portfolios";
    const { portfolio } = (await api<PortfolioResponse>(server.baseURL, root, {
      jar: owner, method: "POST", json: { name: "Growth", projectIds: [project.id] },
    })).data;
    const email = "decision@example.com";
    const reviewer = await inviteUser(server, owner, ws.id, "review@example.com", "member");
    const approver = await inviteUser(server, owner, ws.id, email, "member");
    const me = async (jar: typeof owner) => (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
    const actors = { reviewer: await me(reviewer), approver: await me(approver) };
    let id = 0;
    const plan = newInvestmentPlan(await me(owner), () => String(++id));
    plan.readers = [actors.reviewer, actors.approver];
    plan.recommended = "2";
    plan.rationale = "First proposal";
    plan.items.push({ id: "core", name: "Core", fixed: true, cost: 3000000, days: [],
      benefit: "Launch", proposer: "", projectId: null });
    const source = await createProject(server,owner,ws.id,"Execution");
    plan.items[0]!.projectId = source.id;
    const now = await page.evaluate(()=>[new Date().getFullYear(),Math.floor(new Date().getMonth()/3)+1]);
    const quarter = now[0]+"-Q"+now[1];
    const endpoint = root+"/"+portfolio.id+"/investments/"+quarter;
    const put = async (path:string,jar:typeof owner,json:unknown) =>
      expect((await api(server.baseURL,path,{method:"PUT",jar,json})).status).toBe(200);
    await put(endpoint,owner,{revision:0,plan});
    await put(endpoint+"/workflow",owner,{revision:1,version:0,action:"submit",...actors});
    await put(endpoint+"/workflow",reviewer,{revision:1,version:1,action:"review"});
    await put(endpoint+"/workflow",approver,{revision:1,version:2,action:"approve",scenario:"2",reason:"Fund"});
    const other = (await api<PortfolioResponse>(server.baseURL,root,{method:"POST",jar:owner,
      json:{name:"Operations",projectIds:[source.id]}})).data.portfolio;
    const second = root+"/"+other.id+"/investments/"+quarter;
    // Distinct local line IDs can share one explicit funding identity.
    const otherPlan = {...plan,items:[{...plan.items[0]!,id:"local",sharedKey:"core"}]};
    await put(second,owner,{revision:0,plan:otherPlan});
    await put(second+"/workflow",owner,{revision:1,version:0,action:"submit",...actors});
    await put(second+"/workflow",reviewer,{revision:1,version:1,action:"review"});
    await put(second+"/workflow",approver,{revision:1,version:2,action:"approve",scenario:"2",reason:"Fund"});
    await put("/api/v1/projects/"+project.id+"/planning",owner,{action:"publish",revision:0,health:"on_track",
      progress:"On time",concerns:"",next:"Decision"});
    const url = server.baseURL+"/?workspace="+ws.id+"&project="+project.id+"&view=portfolios&portfolio="+portfolio.id;
    const signIn = async (tab:typeof page,email:string,password:string)=>{
      expect((await tab.request.post(server.baseURL+"/api/auth/sign-in/email",{
        headers:{origin:server.baseURL},data:{email,password},
      })).ok()).toBe(true);
      await tab.goto(url);
    };
    await signIn(page,ADMIN_EMAIL,ADMIN_PASSWORD);
    await page.click("[data-pf-investment]");
    await page.click("[data-inv=workflow]");
    const flow = (key:string)=>page.locator("[data-flow="+key+"]");
    await flow("roadmap").click();
    const date = (month:number,day:number)=>new Date(Date.UTC(now[0]!,3*now[1]!+month,day)).toISOString().slice(0,10);
    const original = date(-1,28), revised = date(0,3);
    await flow("start").fill(date(-2,1));
    await flow("end").fill(original);
    await flow("milestone").fill("Alpha");
    await flow("milestoneOn").fill(original);
    await flow("reached").check();
    await flow("schedule").click();
    await expect(flow("cancel")).toHaveCount(0);
    await flow("end").fill(revised);
    await flow("milestone").fill("Launch");
    await flow("milestoneOn").fill(revised);
    await expect(flow("reached")).not.toBeChecked();
    await flow("changeReason").fill("Check dependencies");
    await flow("schedule").click();
    await expect(page.locator(".wf-panel")).toContainText("Awaiting approval");
    const decider = await browser.newPage();
    try {
      await signIn(decider,email,USER_PASSWORD);
      await decider.click("[data-pf-investment]");
      await decider.click("[data-inv=workflow]");
      await decider.click("[data-flow=roadmap]");
      await decider.fill("[data-flow=changeReason]","Accepted");
      await decider.click("[data-flow=acceptChange]");
      await expect(decider.locator("[data-flow=acceptChange]")).toHaveCount(0);
      await expect(decider.locator(".wf-panel")).toContainText("Accepted");
    } finally { await decider.close(); }
    await page.reload();
    await page.click("[data-pf-investment]");
    await page.click("[data-inv=workflow]");
    await flow("roadmap").click();
    await expect(flow("reached")).not.toBeChecked();
    await flow("goals").click();
    await flow("goal").fill("Lead time");
    await flow("direction").selectOption("decrease");
    await flow("baseline").fill("10");
    await flow("target").fill("5");
    await flow("actual").fill("6");
    await flow("owner").selectOption(actors.reviewer);
    await flow("measured").fill("2024-08-12");
    await flow("measure").click();
    await expect(page.locator(".wf-panel")).toContainText("Measurement history (1)");
    await expect(page.locator(".wf-panel progress:visible")).toHaveAttribute("value","80");
    await expect(page.locator(".wf-panel details progress")).toHaveAttribute("value","80");
    await flow("owner").selectOption(actors.approver);
    await flow("goalSave").click();
    await expect(flow("cancel")).toHaveCount(0);
    await expect(page.locator(".wf-panel")).toContainText("Measurement history (1)");
    await expect(flow("owner")).toHaveValue(actors.approver);
    await expect(flow("measured")).toHaveValue("2024-08-12");
    await flow("actual").fill("7");
    await flow("measurementReason").fill("Rechecked");
    await flow("measure").click();
    await expect(page.locator(".wf-panel")).toContainText("Measurement history (2)");
    await expect(page.locator(".wf-panel progress:visible")).toHaveAttribute("value","60");
    await page.click("[data-inv=close]");
    await page.click("[data-pf-outlook]");
    await page.check("[data-outlook-id="+other.id+"]");
    await page.click("[data-outlook-apply]");
    await expect(page.locator("[data-outlook-total]")).toContainText("¥3,000,000");
    await expect(page.locator("[data-outlook-row=approved]")).toHaveCount(2);
    await expect(page.locator("[data-outlook-row=existing]")).toContainText("Planning");
    await expect(page.locator("[data-outlook-row=approved]").first()).toContainText(original);
    await expect(page.locator("[data-outlook-row=approved]").first()).toContainText(revised);
    await expect(page.locator(".pf-original")).toHaveCount(1);
    await expect(page.locator(".pf-current")).toHaveCount(2);
    await page.selectOption("[data-outlook-filter]","delayed");
    const delayed = page.locator("[data-outlook-row]");
    await expect(delayed).toHaveCount(1);
    await delayed.click();
    const pane = page.locator(".pf-item-pane");
    await expect(pane).toContainText("Check dependencies");
    await expect(pane).toContainText(original);
    await expect(pane).toContainText(revised);
    await page.mouse.click(20,100);
    await expect(pane).toHaveCount(0);
    await expect(delayed).toBeFocused();
    await page.selectOption("[data-outlook-filter]","all");
    await page.check("[data-outlook-split]");
    await expect(page.locator(".pf-split")).toContainText("1/2 (50%) · ¥1,500,000");
    await page.setViewportSize({width:390,height:844});
    expect(await page.locator(".pf-outlook").evaluate(n=>n.scrollWidth<=n.clientWidth+1)).toBeTruthy();
    const nextQuarter = revised.slice(0,4)+"-Q"+Math.ceil(Number(revised.slice(5,7))/3);
    await page.fill("[data-quarter=from]",nextQuarter);
    await page.fill("[data-quarter=to]",nextQuarter);
    await page.selectOption("[data-outlook-mode]","execution");
    await page.click("[data-outlook-apply]");
    await expect(page.locator("[data-outlook-row=approved]")).toContainText("Funded outside");
    await expect(page.locator("[data-outlook-total]")).not.toContainText("3,000,000");
    // Reproduce a rollup redraw between clicking Weekly digest and loading its editor.
    let releaseRollup!: () => void;
    const holdRollup = new Promise<void>(resolve => { releaseRollup = resolve; });
    await page.route("**/portfolios/" + portfolio.id + "/rollup*", async route => {
      await holdRollup;
      await route.continue();
    }, { times: 1 });
    await page.keyboard.press("Escape");
    const weekly = page.locator("[data-pf-weekly]");
    const originalButton = await weekly.elementHandle();
    await page.route("**/portfolio-editors-*.js", async route => {
      releaseRollup();
      await originalButton.waitForElementState("hidden", { timeout: 10000 });
      await route.continue();
    });
    await weekly.click();
    await expect(page.locator("[data-pf-note=changes]")).toBeVisible();
    await page.fill("[data-pf-note=changes]","Private only");
    await page.click("[data-pf-briefings]");
    await page.check("[data-brief-source="+project.id+"]");
    await page.check("[data-brief-reader="+actors.reviewer+"]");
    await page.fill("[data-brief-note=decisions]","Discuss launch");
    await page.selectOption("[data-brief-owner]",actors.reviewer);
    await page.fill("[data-brief-due]","2027-01-03");
    await page.click("[data-brief-preview]");
    await expect(page.locator("[data-brief-review]")).toContainText("On time");
    await put("/api/v1/projects/"+project.id+"/planning",owner,{action:"publish",revision:1,health:"at_risk",
      progress:"Updated progress",concerns:"Restricted concern",next:"Board decision"});
    await page.click("[data-brief-publish]");
    await expect(page.locator(".pf-brief [role=status]")).toContainText("changed");
    await expect(page.locator("[data-brief-list]")).not.toContainText("Discuss launch");
    await page.click("[data-brief-preview]");
    await expect(page.locator("[data-brief-review]")).toContainText("Updated progress");
    await page.click("[data-brief-publish]");
    const report = page.locator("[data-brief-list]");
    await expect(report).toContainText("Updated progress");
    await expect(report).toContainText("Discuss launch");
    await expect(report).not.toContainText("Private only");
    await put("/api/v1/projects/"+project.id+"/planning",owner,{action:"publish",revision:2,health:"on_track",
      progress:"Later",concerns:"Not reviewed",next:"Different"});
    await page.locator(".pf-brief .prood-planning-body > details > summary").click();
    await expect(page.locator("[data-brief-mode]")).toHaveValue("audience");
    await page.check("[data-brief-reader="+actors.approver+"]");
    await page.click("[data-brief-preview]");
    await expect(page.locator("[data-brief-review]")).toContainText("Updated progress");
    await page.click("[data-brief-publish]");
    await expect(report).toContainText("v2");
    await expect(report).not.toContainText("Not reviewed");
    await report.locator("summary").click();
    await report.locator('input[value="'+project.id+'.progress"]').check();
    await report.locator("input[value=decisions]").check();
    await page.context().addInitScript(()=>{window.print=()=>{};});
    const printing = page.waitForEvent("popup");
    await report.locator("[data-brief-print]").click();
    const output = await printing;
    await expect(output.locator("body")).toContainText("Discuss launch");
    await expect(output.locator("body")).toContainText("Updated progress");
    await expect(output.locator("body")).not.toContainText("Restricted concern");
    await expect(output.locator("body")).not.toContainText("Board decision");
    await output.locator("button").click();
    await expect(output.locator("button")).toHaveCount(0);
    await output.close();
    page.once("dialog",d=>void d.accept());
    await page.click("[data-brief-withdraw]");
    await expect(report).not.toContainText("Discuss launch");
  } finally { await server.close(); }
});
