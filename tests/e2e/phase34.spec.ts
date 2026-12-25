import { expect, test, type Page } from "@playwright/test";
import type { InvestmentSummary, MeResponse, PortfolioResponse } from "@prood/contracts";
import { newInvestmentPlan } from "@prood/domain";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace, inviteUser, startE2EServer,
} from "./helpers.js";

async function setup(page:Page,server:Awaited<ReturnType<typeof startE2EServer>>) {
  const owner = await bootstrapAdmin(server);
  const ws = await createWorkspace(server,owner,"Portfolio","portfolio");
  const project = await createProject(server,owner,ws.id,"Product");
  const root = "/api/v1/workspaces/"+ws.id+"/portfolios";
  const create = async (name:string)=>(await api<PortfolioResponse>(server.baseURL,root,{
    method:"POST",jar:owner,json:{name,projectIds:[project.id]},
  })).data.portfolio;
  const first = await create("Growth"), second = await create("Operations");
  const quarter = await page.evaluate(()=>{
    const now = new Date();
    return now.getFullYear()+"-Q"+(1+Math.floor(now.getMonth()/3));
  });
  const endpoint = root+"/"+first.id+"/investments/"+quarter;
  const url = server.baseURL+"/?workspace="+ws.id+"&project="+project.id+"&view=portfolios&portfolio="+first.id;
  const auth = await page.request.post(server.baseURL+"/api/auth/sign-in/email",{
    headers:{origin:server.baseURL},data:{email:ADMIN_EMAIL,password:ADMIN_PASSWORD},
  });
  expect(auth.ok()).toBe(true);
  return {owner,ws,project,first,second,quarter,endpoint,url};
}

test("portfolio page links, draft protection and outlook scope survive navigation",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,second,quarter} = await setup(page,server);
    await page.setViewportSize({width:390,height:844});
    const requests:string[] = [];
    page.on("request",r=>{ if (r.url().includes("/investments/")) requests.push(r.url()); });
    await page.goto(url);
    const summary = page.locator("[data-pf-summary]");
    await expect(summary).toContainText("Register your first item");
    expect(requests.every(u=>u.endsWith("/summary"))).toBe(true);
    for (const tab of ["investment","outlook"]) await expect(page.locator("[data-pf-"+tab+"]")).toBeInViewport({ratio:1});
    await page.locator(".pf-quarter-summary summary").click();
    await expect(summary).not.toBeVisible();
    await page.reload();
    await expect(summary).toContainText("Register your first item");
    await expect(summary).not.toBeVisible();
    await page.locator(".pf-quarter-summary summary").click();
    await summary.locator("a").first().click();
    await expect(page.locator("[data-inv=ledger]")).toHaveAttribute("aria-pressed","true");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await page.click("[data-inv=settings]");
    await page.fill("[data-inv=budget]","12345");
    page.once("dialog",dialog=>void dialog.dismiss());
    await page.click("[data-pf-outlook]");
    await expect(page.locator("[data-inv=budget]")).toHaveValue("12345");
    await expect(page).toHaveURL(/pfSection=settings/);
    page.once("dialog",dialog=>void dialog.accept());
    await page.click("[data-inv=next]");
    await expect(page.locator("[data-inv=compare]")).toBeVisible();
    const next = new URL(page.url()).searchParams.get("pfQuarter");
    expect(next).not.toBe(quarter);
    await page.reload();
    await expect(page.locator(".inv-header")).toContainText(next!);
    await page.click("[data-pf-outlook]");
    await expect(page.locator("[data-quarter=from]")).toHaveValue(next!);
    await expect(page.locator("[data-quarter=to]")).toHaveValue(next!);
    await page.check("[data-outlook-id="+second.id+"]");
    await page.selectOption("[data-outlook-mode]","execution");
    await page.click("[data-outlook-apply]");
    await expect(page).toHaveURL(/pfMode=execution/);
    await page.reload();
    await expect(page.locator("[data-outlook-mode]")).toHaveValue("execution");
    await expect(page.locator("[data-outlook-id="+second.id+"]")).toBeChecked();
    await page.goBack();
    await expect(page.locator("[data-outlook-mode]")).toHaveValue("investment");
    await expect(page.locator("[data-outlook-id="+second.id+"]")).not.toBeChecked();
    await page.goBack();
    await expect(page.locator(".inv-header")).toContainText(next!);
    await page.click("[data-inv=close]");
    await expect(page).not.toHaveURL(/pfView|pfMode|pfQuarter/);
    await summary.locator("a").last().click();
    await expect(page.locator("[data-quarter=to]")).toHaveValue(quarter);
    await page.keyboard.press("Escape");
    await expect(summary).toBeVisible();
    await page.setViewportSize({width:1280,height:900});
    await page.click("[data-nav-view=home]");
    await expect(page).not.toHaveURL(/pfView|portfolio=|pfSection/);
  } finally { await server.close(); }
});

test("only authorized summary data is shown and missing forecasts never count as zero",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,ws,project,owner,endpoint,second} = await setup(page,server);
    const reviewer = await inviteUser(server,owner,ws.id,"reviewer@example.com","member");
    const approver = await inviteUser(server,owner,ws.id,"approver@example.com","member");
    const other = await inviteUser(server,owner,ws.id,"other@example.com","member");
    const me = async (jar:typeof owner)=>(await api<MeResponse>(server.baseURL,"/api/v1/me",{jar})).data.user.id;
    const read = (jar:typeof owner)=>api<InvestmentSummary>(server.baseURL,endpoint+"/summary",{jar});
    expect((await read(other)).status).toBe(404);
    expect((await read(owner)).data.plan).toBeNull();
    const actors = {reviewer:await me(reviewer),approver:await me(approver)};
    const put = async (path:string,jar:typeof owner,json:unknown)=>
      expect((await api(server.baseURL,path,{jar,method:"PUT",json})).status).toBe(200);
    let id = 0;
    const plan = newInvestmentPlan(await me(owner),()=>String(++id));
    plan.readers = Object.values(actors);
    plan.budget = 5000;
    plan.recommended = "2";
    plan.rationale = "Do not send this private text in the summary";
    for (const item of ["first","second"]) plan.items.push({id:item,name:"Sensitive "+item,fixed:true,
      projectId:project.id,cost:1000,days:[],benefit:"",proposer:""});
    await put(endpoint,owner,{revision:0,plan});
    expect((await read(other)).status).toBe(404);
    expect((await read(reviewer)).data.plan).toMatchObject({stage:"draft",scenario:"B",cost:null,projects:[]});
    await put(endpoint+"/workflow",owner,{revision:1,version:0,action:"submit",...actors});
    expect((await read(owner)).data.plan?.stage).toBe("review");
    await put(endpoint+"/workflow",reviewer,{revision:1,version:1,action:"review"});
    await put(endpoint+"/workflow",approver,{revision:1,version:2,action:"approve",scenario:"2",reason:"Approved"});
    const forecast = (item:string,version:number,value:number)=>put(endpoint+"/workflow",owner,{
      action:"schedule",revision:1,version,schedule:{item,forecast:value,start:null,end:null,milestone:"",
        milestoneOn:null,reached:false,dependsOn:null,goal:"",unit:"",target:null,actual:null},
    });
    await forecast("first",3,0);
    const partial = (await read(owner)).data;
    expect(JSON.stringify(partial)).not.toMatch(/Sensitive|private text/);
    expect(partial.plan).toMatchObject({cost:2000,forecast:null,missingForecast:1,
      projects:[{id:project.id,cost:2000,forecast:null}]});
    await page.goto(url);
    const diff = page.locator("td[data-pf-money=difference]");
    await expect(diff).toHaveText("Missing");
    await page.locator(".pf-summary a").last().click();
    const delta = page.locator("[data-outlook-variance] strong");
    await expect(delta).toHaveText("—");
    await page.selectOption("[data-outlook-filter]","missing");
    await page.reload();
    const rows = page.locator("[data-outlook-row]");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Sensitive second");
    await rows.click();
    const pane = page.locator(".pf-item-pane");
    await expect(pane).toContainText("Not recorded");
    await page.goBack();
    await expect(pane).toHaveCount(0);
    await expect(rows).toBeFocused();
    await page.goto(url);
    await expect(diff).toHaveText("Missing");
    await forecast("second",4,2300);
    await put(endpoint,owner,{revision:1,plan:{...plan,budget:1,readers:[actors.approver]}});
    expect((await read(reviewer)).status).toBe(404);
    expect((await read(owner)).data.plan).toMatchObject({stage:"approved",cost:2000,forecast:2300,
      missingForecast:0,budget:5000,revision:1,latest:2});
    await page.reload();
    await expect(diff).toHaveText("+¥300");
    await diff.click();
    await expect(pane).toContainText("Sensitive first");
    await page.keyboard.press("ArrowDown");
    await expect(pane).toContainText("Sensitive second");
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-pf-project-item]")).toBeFocused();
    await page.locator(".pf-summary a").last().click();
    await expect(delta).toHaveText("+¥300");
    await page.selectOption("[data-outlook-filter]","variance");
    await rows.last().click();
    await page.click("[data-item-action=compare]");
    await expect(page.locator("[data-comparison-item=second]")).toHaveCount(3);
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await page.goBack();
    await expect(pane).toContainText("Sensitive second");
    await expect(page.locator("[data-outlook-filter]")).toHaveValue("variance");
    await page.route("**/portfolio-outlook?*",route=>route.fulfill({status:404,json:{}}));
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await expect(pane).toContainText("This item is unavailable");
    await expect(page.locator("body")).not.toContainText("Sensitive second");
    await expect(page.locator("[data-item-action=compare]")).toHaveCount(0);
    await page.goto(url);
    await page.locator(".pf-summary a").first().click();
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await expect(page.locator("[data-inv=save]")).toHaveCount(0);
    await page.click("[data-portfolio-id="+second.id+"]");
    await expect(page).not.toHaveURL(/pfVersion/);
    await expect(page.locator("[data-inv=save]")).toBeVisible();
  } finally { await server.close(); }
});

test("a late summary cannot replace another portfolio or leak a revoked amount",async ({page})=>{
  const server = await startE2EServer();
  let release!:()=>void;
  const wait = new Promise<void>(resolve=>{release=resolve;});
  try {
    const {url,second,quarter,project,endpoint} = await setup(page,server);
    const plan = {stage:"approved",revision:1,latest:1,comparisons:3,budget:2000,scenario:"Example",
      missingCost:0,missingForecast:0,delayed:0,cost:1000,forecast:1300,
      projects:[{id:project.id,cost:1000,forecast:1300}]};
    let stale = true;
    await page.route("**/investments/*/summary",async route=>{
      if (route.request().url().endsWith(endpoint+"/summary")) {
        await wait;
        await route.fulfill({json:{quarter,plan:{...plan,scenario:"Old portfolio"}}});
      } else if (stale) await route.fulfill({json:{quarter,plan}});
      else await route.fulfill({status:404,json:{}});
    });
    const started = page.waitForRequest(r=>r.url().endsWith(endpoint+"/summary"));
    await page.goto(url);
    await started;
    await expect(page.getByTestId("portfolio-rollup-table")).toBeVisible();
    await page.click("[data-portfolio-id="+second.id+"]");
    const summary = page.locator(".pf-summary");
    const diff = page.locator("td[data-pf-money=difference]");
    await expect(summary).toContainText("Example");
    const late = page.waitForResponse(r=>r.url().endsWith(endpoint+"/summary"));
    release();
    await late;
    await expect(diff).toHaveText("+¥300");
    await expect(summary).toContainText("Example");
    stale = false;
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await expect(summary).toBeHidden();
    await expect(diff).toBeHidden();
    await expect(page.getByTestId("portfolios-view")).not.toContainText("¥300");
  } finally { release(); await server.close(); }
});

test("cancelled Back preserves both the draft and the previous investment section",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url} = await setup(page,server);
    await page.goto(url);
    await page.click("[data-pf-investment]");
    await page.click("[data-inv=ledger]");
    const ledger = page.url();
    await page.click("[data-inv=settings]");
    const settings = page.url();
    await page.fill("[data-inv=budget]","800");
    page.once("dialog",d=>void d.dismiss());
    await page.goBack();
    await expect(page).toHaveURL(settings);
    await expect(page.locator("[data-inv=budget]")).toHaveValue("800");
    page.once("dialog",d=>void d.accept());
    await page.goBack();
    await expect(page).toHaveURL(ledger);
    await expect(page.locator("[data-inv=ledger]")).toHaveAttribute("aria-pressed","true");
    await page.goForward();
    await expect(page).toHaveURL(settings);
    await expect(page.locator("[data-inv=budget]")).toHaveValue("");
  } finally { await server.close(); }
});

test("a transient portfolio refresh failure keeps the investment draft editable",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url} = await setup(page,server);
    await page.goto(url);
    await page.click("[data-pf-investment]");
    await page.click("[data-inv=settings]");
    const budget = page.locator("[data-inv=budget]");
    await budget.fill("12345");
    const list = "**/workspaces/*/portfolios";
    await page.route(list,route=>route.fulfill({status:503,json:{}}),{times:1});
    const refresh = ()=>page.evaluate(()=>window.dispatchEvent(new Event("prood:portfolios-refresh")));
    await refresh();
    await expect(page.getByTestId("portfolios-view").getByRole("alert")).toBeVisible();
    await expect(budget).toHaveValue("12345");
    await refresh();
    await expect(page.getByTestId("portfolios-view").getByRole("alert")).toHaveCount(0);
    await expect(budget).toHaveValue("12345");
    await page.click("[data-inv=save]");
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await page.reload();
    await expect(budget).toHaveValue("12345");
  } finally { await server.close(); }
});

test("an outlook response superseded by a permission refresh cannot repopulate amounts",async ({page})=>{
  const server = await startE2EServer();
  let release!:()=>void;
  const wait = new Promise<void>(resolve=>{release=resolve;});
  try {
    const {url,first,quarter} = await setup(page,server);
    let requests = 0;
    const pattern = "**/portfolio-outlook?*";
    await page.route(pattern,async route=>{
      if (++requests!==1) return route.fulfill({status:404,json:{}});
      await wait;
      await route.fulfill({json:{rows:[{portfolio:first.id,quarter,item:"one",stage:"approved",
        name:"Obsolete plan",project:null,cost:98765,forecast:null}]}});
    });
    await page.goto(url);
    const initial = page.waitForRequest(pattern);
    await page.click("[data-pf-outlook]");
    await initial;
    await page.evaluate(()=>window.dispatchEvent(new Event("prood:portfolios-refresh")));
    release();
    await expect.poll(()=>requests).toBeGreaterThan(1);
    await expect(page.locator(".pf-outlook .prood-planning-body")).toHaveAttribute("aria-busy","false");
    await expect(page.locator("[data-outlook-total]")).toHaveCount(0);
    await expect(page.locator(".pf-outlook")).not.toContainText("Obsolete plan");
  } finally { release(); await server.close(); }
});

test("an explicit revision stays pinned when a new latest plan is saved",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {owner,url,endpoint,quarter} = await setup(page,server);
    const user = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:owner})).data.user;
    let id=0;
    const plan = newInvestmentPlan(user.id,()=>String(++id));
    const save = async (revision:number,budget:number)=>{
      const result = await api(server.baseURL,endpoint,{method:"PUT",jar:owner,json:{revision,plan:{...plan,budget}}});
      expect(result.status).toBe(200);
    };
    await save(0,100);
    await page.goto(url+"&pfView=investment&pfQuarter="+quarter+"&pfSection=settings&pfVersion=1");
    const budget = page.locator("[data-inv=budget]");
    await expect(budget).toHaveValue("100");
    await expect(budget).toBeDisabled();
    await save(1,200);
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    const history = page.locator("[data-inv=history]");
    await expect(history.locator("option")).toHaveCount(2);
    await expect(history).toHaveValue("1");
    await expect(budget).toHaveValue("100");
    await expect(budget).toBeDisabled();
    await history.selectOption("2");
    await expect(page).not.toHaveURL(/pfVersion/);
    await page.click("[data-inv=settings]");
    await expect(budget).toHaveValue("200");
    await expect(budget).toBeEnabled();
  } finally { await server.close(); }
});

test("a late portfolio restoration does not relabel an open editor",async ({page})=>{
  const server = await startE2EServer();
  let release!:()=>void;
  const wait = new Promise<void>(resolve=>{release=resolve;});
  try {
    const {url,first,second,owner,endpoint} = await setup(page,server);
    const path = endpoint.split("/investments/")[0]!;
    expect((await api(server.baseURL,path,{method:"PATCH",jar:owner,
      json:{expectedVersion:first.version,archived:true}})).status).toBe(200);
    await page.goto(url.replace(first.id,second.id));
    await page.click("[data-pf-archives] summary");
    await page.route("**"+path,async route=>{await wait; await route.continue();});
    const restoring = page.waitForRequest("**"+path);
    await page.click("[data-pf-restore]");
    await restoring;
    await page.click("[data-pf-investment]");
    await page.click("[data-inv=settings]");
    await page.fill("[data-inv=budget]","456");
    release();
    await expect(page.locator("[data-portfolio-id="+first.id+"]")).toBeVisible();
    await expect(page.locator(".prood-portfolios-detail-title")).toHaveText(second.name);
    await expect(page).toHaveURL(new RegExp("portfolio="+second.id));
    await expect(page.locator("[data-inv=budget]")).toHaveValue("456");
    const save = page.waitForRequest(r=>r.method()==="PUT" && r.url().includes("/investments/"));
    await page.click("[data-inv=save]");
    expect((await save).url()).toContain("/portfolios/"+second.id+"/");
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
  } finally { release(); await server.close(); }
});

test("outlook scope choices follow list changes without applying pending filters",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,owner,second} = await setup(page,server);
    await page.goto(url);
    await page.click("[data-pf-outlook]");
    const checkbox = page.locator("[data-outlook-id="+second.id+"]");
    await checkbox.check();
    await page.fill("[data-quarter=from]","2025-Q1");
    const path = "/api/v1/workspaces/"+second.workspaceId+"/portfolios/"+second.id;
    const renamed = "Renamed scope";
    expect((await api(server.baseURL,path,{method:"PATCH",jar:owner,
      json:{expectedVersion:second.version,name:renamed}})).status).toBe(200);
    await page.evaluate(()=>window.dispatchEvent(new Event("prood:portfolios-refresh")));
    await expect(page.locator("[data-portfolio-id="+second.id+"]")).toContainText(renamed);
    await expect(page.locator(".pf-outlook").getByLabel(renamed)).toBeChecked();
    await expect(page.locator("[data-quarter=from]")).toHaveValue("2025-Q1");
    await expect(page.locator("[data-outlook-total]")).toHaveCount(0);
    await expect(page).not.toHaveURL(new RegExp(second.id));
  } finally { await server.close(); }
});

test("an outlook item opens its own portfolio, quarter and revision on a narrow screen",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,ws,project,owner,first,second,quarter} = await setup(page,server);
    const period = (Number(quarter.slice(0,4))-1)+"-Q4";
    const user = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:owner})).data.user;
    let id = 0;
    const plan = newInvestmentPlan(user.id,()=>String(++id));
    plan.items.push({id:"other",name:"Other proposal",fixed:true,projectId:project.id,
      cost:5000,days:[],benefit:"",proposer:""});
    const endpoint = "/api/v1/workspaces/"+ws.id+"/portfolios/"+second.id+"/investments/"+period;
    expect((await api(server.baseURL,endpoint,{method:"PUT",jar:owner,json:{revision:0,plan}})).status).toBe(200);
    await page.setViewportSize({width:390,height:844});
    await page.goto(url+"&pfView=outlook&pfFrom="+period+"&pfIds="+first.id+","+second.id);
    const viewport = page.locator(".pf-time-scroll");
    await expect(viewport).toBeVisible();
    await expect.poll(()=>viewport.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
    const row = page.locator("[data-outlook-row=draft]");
    await row.click();
    const pane = page.locator(".pf-item-pane");
    await expect(pane).toContainText("Other proposal");
    await page.reload();
    await expect(pane).toContainText("Operations");
    await page.click("[data-item-action=compare]");
    await expect(page.locator("[data-comparison-item=other]")).toHaveCount(3);
    const query = new URL(page.url()).searchParams;
    expect(query.get("portfolio")).toBe(second.id);
    expect(query.get("pfQuarter")).toBe(period);
    expect(query.get("pfVersion")).toBe("1");
    await page.reload();
    await expect(page.locator("[data-comparison-item=other]")).toHaveCount(3);
    await page.goBack();
    await expect(pane).toContainText("Other proposal");
    await page.click("[data-item-action=close]");
    await expect(row).toBeFocused();
    expect(new URL(page.url()).searchParams.get("portfolio")).toBe(first.id);
    await expect(page.locator("[data-outlook-id="+second.id+"]")).toBeChecked();
  } finally { await server.close(); }
});

test("overview item progress and estimated dates follow the subtask toggle",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,owner,project} = await setup(page,server);
    const parent = await createTask(server,owner,project.id,{title:"Parent",dueOn:"2027-04-10"});
    await createTask(server,owner,project.id,{title:"Subtask",parentTaskId:parent.id,dueOn:"2027-05-20"});
    await page.goto(url+"&pfSub=0");
    const details = page.locator(".pf-item-pane");
    await page.click("[data-pf-project-item]");
    await expect(details).toContainText("(0/1)");
    await expect(details).toContainText("2027-04-10");
    await expect(details).not.toContainText("2027-05-20");
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await page.locator(".prood-portfolios-detail-toolbar input").check();
    await page.click("[data-pf-project-item]");
    await expect(details).toContainText("(0/2)");
    await expect(details).toContainText("2027-05-20");
  } finally { await server.close(); }
});

test("closing a restored item consumes only the detail entry and restores the scrolled row",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,owner,endpoint} = await setup(page,server);
    const user = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:owner})).data.user;
    let id = 0;
    const plan = newInvestmentPlan(user.id,()=>String(++id));
    for (let i=1;i<=14;i++) plan.items.push({id:"draft"+i,name:"Proposal "+i,
      fixed:true,projectId:null,cost:500,days:[],benefit:"",proposer:""});
    expect((await api(server.baseURL,endpoint,{method:"PUT",jar:owner,json:{revision:0,plan}})).status).toBe(200);
    await page.setViewportSize({width:390,height:844});
    await page.goto(url);
    await page.locator(".pf-summary a").last().click();
    const row = page.locator("[data-outlook-row=draft]").last();
    await row.click();
    const viewport = page.locator(".pf-time-scroll");
    const offset = ()=>viewport.evaluate(el=>[el.scrollLeft,el.scrollTop]);
    const before = await offset();
    expect(before[1]).toBeGreaterThan(0);
    await page.click("[data-item-action=compare]");
    await expect(page.locator("[data-comparison-item=draft14]")).toHaveCount(3);
    await page.goBack();
    await expect(page.locator(".pf-item-pane")).toContainText("Proposal 14");
    await page.keyboard.press("Escape");
    await expect(page.locator(".pf-item-pane")).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect.poll(offset).toEqual(before);
    await page.goBack();
    await expect(page.locator("[data-pf-summary]")).toBeVisible();
  } finally { await server.close(); }
});

test("a multi-portfolio outlook keeps the source and restores focus after an in-flight refresh",async ({page})=>{
  const server = await startE2EServer();
  let release!:()=>void;
  const pending = new Promise<void>(resolve=>{release=resolve;});
  try {
    const {url,first,second,quarter} = await setup(page,server);
    const pattern = "**/portfolio-outlook?*";
    let pause = false;
    await page.route(pattern,async route=>{
      if (pause) await pending;
      await route.fulfill({json:{rows:[{portfolio:second.id,quarter,item:"one",stage:"approved",
        name:"Migration",project:null,revision:1,cost:100,forecast:150,
        original:{start:"2026-09-01",end:"2026-09-28"},current:{start:"2026-09-01",end:"2026-10-03"}}]}});
    });
    await page.goto(url+"&pfView=outlook&pfIds="+first.id+","+second.id);
    const row = page.locator("[data-outlook-row=approved]");
    await row.click();
    await expect(page.locator(".pf-item-pane")).toContainText("Migration");
    pause = true;
    const request = page.waitForRequest(pattern);
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await request;
    await page.keyboard.press("Escape");
    await expect(page.locator(".pf-item-pane")).toHaveCount(0);
    release();
    await expect(page.locator(".pf-outlook .prood-planning-body")).toHaveAttribute("aria-busy","false");
    await expect(row).toBeFocused({timeout:3000});
    await expect(row).toContainText("Operations");
    await expect(page.locator(".pf-slips button")).toContainText("Operations");
    await expect(page.locator(".pf-slips button")).toContainText(quarter);
  } finally { release(); await server.close(); }
});
