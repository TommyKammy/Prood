import { expect, test, type Page } from "@playwright/test";
import type { InvestmentResponse, InvestmentSummary, MeResponse, PortfolioResponse } from "@prood/contracts";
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

test("investment tabs share the page background and alignment on desktop and mobile",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,quarter,owner,endpoint} = await setup(page,server);
    const user = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:owner})).data.user;
    let id = 0;
    const plan = newInvestmentPlan(user.id,()=>String(++id));
    plan.items.push({id:"core",name:"Core",fixed:true,projectId:null,cost:100,days:[],benefit:"",proposer:""});
    expect((await api(server.baseURL,endpoint,{method:"PUT",jar:owner,json:{revision:0,plan}})).status).toBe(200);
    await page.goto(url+"&pfView=investment&pfQuarter="+quarter);
    const panel = page.locator(".pf-page.inv-dialog");
    const content = panel.locator(".inv-content");
    for (const width of [1280,390]) {
      await page.setViewportSize({width,height:900});
      for (const tab of ["compare","ledger","resources","settings","workflow"]) {
        const button = content.locator(".inv-nav [data-inv="+tab+"]");
        await button.click();
        await expect(button).toHaveAttribute("aria-pressed","true");
        await expect(content).toHaveCSS("background-color",await panel.evaluate(el=>getComputedStyle(el).backgroundColor));
        await expect(content).toHaveCSS("padding-inline-start","0px");
        await expect(content).toHaveCSS("padding-inline-end","0px");
        if (["ledger","resources","settings"].includes(tab)) {
          await expect(content.locator(".inv-section").first()).toHaveCSS("border-inline-start-width","0px");
        }
      }
      const options = content.locator(".wf-option");
      await page.mouse.move(0,0);
      await options.first().focus();
      await page.keyboard.press("Tab");
      const selected = options.nth(1);
      await expect(selected).toBeFocused();
      await page.keyboard.press("Space");
      await expect(selected).toHaveAttribute("aria-pressed","true");
      await expect(selected).not.toHaveCSS("outline-style","none");
      await expect(selected).toHaveCSS("box-shadow","none");
      const normal = await options.first().evaluate(el=>{
        const style = getComputedStyle(el);
        return {border:style.borderColor,background:style.backgroundColor};
      });
      await expect(selected).toHaveCSS("border-color",normal.border);
      await expect(selected).not.toHaveCSS("background-color",normal.background);
    }
  } finally { await server.close(); }
});

test("quarter navigation keeps the menu, focus and latest section while responses arrive out of order",async ({page})=>{
  const server = await startE2EServer();
  let release!:()=>void;
  const wait = new Promise<void>(resolve=>{release=resolve;});
  try {
    const {url,owner,endpoint} = await setup(page,server);
    const user = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:owner})).data.user;
    let id = 0;
    const plan = newInvestmentPlan(user.id,()=>String(++id));
    plan.budget = 500;
    const base = endpoint.slice(0,endpoint.lastIndexOf("/")+1);
    expect((await api(server.baseURL,base+"2027-Q1",{method:"PUT",jar:owner,json:{revision:0,plan}})).status).toBe(200);
    await page.setViewportSize({width:390,height:844});
    await page.goto(url+"&pfView=investment&pfQuarter=2027-Q1&pfSection=settings");
    const budget = page.locator("[data-inv=budget]");
    await expect(budget).toHaveValue("500");
    const outlook = await page.locator(".prood-portfolios-tabs [data-pf-outlook]").elementHandle();
    const nav = page.locator(".inv-nav");
    const buttons = await nav.locator("button").elementHandles();
    expect(buttons).toHaveLength(5);
    const next = page.locator("[data-inv=next]");
    const position = await nav.boundingBox();
    const arrow = await next.boundingBox();
    const pending = page.waitForRequest(req=>req.url().endsWith(base+"2027-Q2"));
    await page.route("**"+base+"2027-Q2",async route=>{
      await wait;
      await route.fulfill({status:403,json:{}});
    });
    await next.click();
    await pending;
    await expect(next).toBeFocused();
    await expect(page.locator("[data-inv=settings]")).toHaveAttribute("aria-pressed","true");
    await expect(budget).toHaveCount(0);
    await expect(page.locator(".inv-body")).toHaveAttribute("aria-busy","true");
    expect(await nav.boundingBox()).toEqual(position);
    expect(await next.boundingBox()).toEqual(arrow);
    await page.click("[data-inv=ledger]");
    await expect(page).toHaveURL(/pfSection=ledger/);
    await next.click();
    await expect(page).toHaveURL(/pfQuarter=2027-Q3/);
    expect(await outlook.evaluate(el=>el.isConnected)).toBe(true);
    await expect(page.locator("[data-pf-outlook]")).toHaveAttribute("href",/pfFrom=2027-Q3/);
    await expect(page.locator("[data-inv=add-item]")).toBeVisible();
    const late = page.waitForResponse(res=>res.url().endsWith(base+"2027-Q2"));
    release();
    await (await late).finished();
    await expect(page.locator("[data-inv=add-item]")).toBeVisible();
    await expect(page.locator("[data-inv=ledger]")).toHaveAttribute("aria-pressed","true");
    await expect(next).toBeFocused();
    expect(await nav.boundingBox()).toEqual(position);
    for (const button of buttons) expect(await button.evaluate(el=>el.isConnected)).toBe(true);
  } finally { release(); await server.close(); }
});

test("scrolled quarter controls stay under the pointer through a shorter plan and a retry",async ({page})=>{
  const server = await startE2EServer();
  let release!:()=>void;
  const wait = new Promise<void>(resolve=>{release=resolve;});
  try {
    const {url,owner,endpoint} = await setup(page,server);
    const user = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:owner})).data.user;
    let id = 0;
    const plan = newInvestmentPlan(user.id,()=>String(++id));
    plan.items.push({id:"one",name:"First proposal",fixed:true,projectId:null,cost:100,days:[],benefit:"",proposer:""});
    const base = endpoint.slice(0,endpoint.lastIndexOf("/")+1);
    expect((await api(server.baseURL,base+"2027-Q1",{method:"PUT",jar:owner,json:{revision:0,plan}})).status).toBe(200);
    await page.setViewportSize({width:390,height:844});
    await page.goto(url+"&pfView=investment&pfQuarter=2027-Q1&pfSection=ledger");
    await expect(page.locator("[data-inv=name-one]")).toBeVisible();
    await page.route("**"+base+"2027-Q2",async route=>{
      await wait;
      await route.fulfill({status:503,json:{}});
    },{times:1});
    await page.locator(".inv-header").evaluate(el=>el.scrollIntoView());
    expect(await page.evaluate(()=>scrollY)).toBeGreaterThan(0);
    const next = page.locator("[data-inv=next]");
    const nav = page.locator(".inv-nav");
    const arrow = await next.boundingBox();
    const menu = await nav.boundingBox();
    await next.click();
    await expect(page.locator(".inv-body")).toHaveAttribute("aria-busy","true");
    expect(await next.boundingBox()).toEqual(arrow);
    expect(await nav.boundingBox()).toEqual(menu);
    release();
    const retry = page.locator("[data-inv=reload]");
    await expect(retry).toBeVisible();
    await expect(page.locator(".inv-body").getByRole("alert")).toContainText("Could not load the investment plan");
    await expect(page.locator("[data-inv=name-one]")).toHaveCount(0);
    expect(await next.boundingBox()).toEqual(arrow);
    await retry.click();
    await expect(page.locator("[data-inv=add-item]")).toBeVisible();
    await expect(page.locator("[data-inv=ledger]")).toBeFocused();
    await expect(page.locator("[data-inv=ledger]")).toHaveAttribute("aria-pressed","true");
    expect(await nav.boundingBox()).toEqual(menu);
    expect(await next.boundingBox()).toEqual(arrow);
    await page.route("**"+base+"2027-Q3",route=>route.fulfill({status:403,json:{}}));
    await next.click();
    await expect(page.locator(".inv-body").getByRole("alert")).toContainText("access");
    await expect(page.locator("[data-inv=ledger]")).toBeDisabled();
    await page.click("[data-inv=prev]");
    await expect(page.locator("[data-inv=add-item]")).toBeVisible();
    await expect(page.locator("[data-inv=ledger]")).toBeEnabled();
  } finally { release(); await server.close(); }
});

test("tabbing through ledger fields keeps the focused input above the sticky footer",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,quarter} = await setup(page,server);
    await page.setViewportSize({width:390,height:640});
    await page.goto(url+"&pfView=investment&pfQuarter="+quarter);
    await page.click("[data-inv=ledger]");
    await page.click("[data-inv=add-item]");
    const panel = page.locator(".pf-page.inv-dialog");
    const next = panel.locator('[data-inv^="benefit-"]');
    await panel.locator('[data-inv^="drop-"]').focus();
    // Position the next input inside the viewport but behind the save bar.
    const clearance = () => next.evaluate(input=>{
      const footer = input.closest(".inv-dialog")!.querySelector("footer")!;
      return footer.getBoundingClientRect().top - input.getBoundingClientRect().bottom;
    });
    await next.evaluate(input=>{
      // The footer may not be stuck to the viewport until after the scroll.
      const footer = input.closest(".inv-dialog")!.querySelector("footer")!;
      const stickyTop = window.innerHeight - footer.getBoundingClientRect().height;
      window.scrollBy(0,input.getBoundingClientRect().bottom - stickyTop - 20);
    });
    await expect(next).toBeInViewport({ratio:1});
    expect(await clearance()).toBeLessThan(0);
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
    expect(await clearance()).toBeGreaterThan(0);
  } finally { await server.close(); }
});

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
    const before = page.url();
    page.once("dialog",dialog=>void dialog.dismiss());
    await page.click("[data-inv=next]");
    await expect(page).toHaveURL(before);
    await expect(page.locator("[data-inv=budget]")).toHaveValue("12345");
    page.once("dialog",dialog=>void dialog.accept());
    await page.click("[data-inv=next]");
    await expect(page.locator("[data-inv=settings]")).toHaveAttribute("aria-pressed","true");
    await expect(page.locator("[data-inv=budget]")).toHaveValue("");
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
    const comparison = async (revision="")=>
      (await api<InvestmentResponse>(server.baseURL,endpoint+revision,{jar:owner})).data;
    expect((await comparison()).review).toMatchObject({stage:"review",revision:1,
      decision:{pendingWith:expect.any(String)}});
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
    expect((await api(server.baseURL,endpoint+"?revision=1",{jar:reviewer})).status).toBe(404);
    expect((await comparison()).review).toEqual({stage:"approved",revision:1});
    expect((await comparison("?revision=1")).review?.decision).toMatchObject({
      reason:"Approved",adopted:"2",changedItems:2,
    });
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
    await expect(page.locator(".inv-adopted")).toHaveAttribute("data-card","2");
    await expect(page.locator(".inv-decision")).toContainText("Approved");
    await expect(page.locator("[data-inv=delivery-outlook]")).toBeVisible();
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

test("refreshing portfolio names keeps the focused investment navigation and current quarter",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,owner,first} = await setup(page,server);
    await page.setViewportSize({width:390,height:844});
    await page.goto(url+"&pfView=investment&pfQuarter=2027-Q1&pfSection=settings");
    await page.click("[data-inv=next]");
    await expect(page.locator("[data-inv=budget]")).toBeVisible();
    const outlook = page.locator(".prood-portfolios-tabs [data-pf-outlook]");
    await outlook.focus();
    const link = await outlook.elementHandle();
    const tabs = page.locator(".prood-portfolios-tabs");
    const left = await tabs.evaluate(el=>{ el.scrollLeft = 60; return el.scrollLeft; });
    expect(left).toBeGreaterThan(0);
    const menu = await page.locator("[data-mobile-menu]").elementHandle();
    await page.evaluate(()=>window.dispatchEvent(new Event("prood:view-tabs-refresh")));
    await menu.waitForElementState("hidden");
    await expect(outlook).toBeFocused();
    expect(await tabs.evaluate(el=>el.scrollLeft)).toBe(left);
    const path = "/api/v1/workspaces/"+first.workspaceId+"/portfolios/"+first.id;
    expect((await api(server.baseURL,path,{method:"PATCH",jar:owner,
      json:{expectedVersion:first.version,name:"Growth 2027"}})).status).toBe(200);
    await page.evaluate(()=>window.dispatchEvent(new Event("prood:portfolios-refresh")));
    await expect(page.locator(".prood-portfolios-detail-title")).toHaveText("Growth 2027");
    expect(await link.evaluate(el=>el.isConnected)).toBe(true);
    await expect(outlook).toBeFocused();
    expect(await tabs.evaluate(el=>el.scrollLeft)).toBe(left);
    await expect(outlook).toHaveAttribute("href",/pfFrom=2027-Q2/);
    await page.click("[data-pf-weekly]");
    await expect(page.locator("dialog.prood-planning[open] h2")).toContainText("Growth 2027");
    await page.keyboard.press("Escape");
    await outlook.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/pfView=outlook.*pfFrom=2027-Q2/);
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
  let finishRollup!:()=>void;
  const rollup = new Promise<void>(resolve=>{finishRollup=resolve;});
  let release!:()=>void;
  const wait = new Promise<void>(resolve=>{release=resolve;});
  try {
    const {url,first,second,owner,endpoint} = await setup(page,server);
    const path = endpoint.split("/investments/")[0]!;
    expect((await api(server.baseURL,path,{method:"PATCH",jar:owner,
      json:{expectedVersion:first.version,archived:true}})).status).toBe(200);
    // Reproduce a late overview redraw after the archive was already expanded.
    await page.route("**/portfolios/*/rollup*",async route=>{await rollup; await route.continue();});
    await page.goto(url.replace(first.id,second.id));
    const summary = page.locator("[data-pf-archives] summary");
    const restore = page.locator('[data-pf-restore="'+first.id+'"]');
    await summary.click();
    await expect(restore).toBeVisible();
    finishRollup();
    await expect(page.getByTestId("portfolio-rollup-table")).toBeVisible();
    await expect(restore).toBeVisible();
    await expect(summary).toBeFocused();
    await page.route("**"+path,async route=>{await wait; await route.continue();});
    const restoring = page.waitForRequest("**"+path);
    await restore.click();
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
  } finally { finishRollup(); release(); await server.close(); }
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
  let releaseWorkspace!:()=>void;
  const workspace = new Promise<void>(resolve=>{releaseWorkspace=resolve;});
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
    // Finish the outlook while the shell is still waiting for its project list.
    await page.route("**/workspaces/*/projects",async route=>{await workspace; await route.continue();});
    const outlook = page.waitForResponse("**/portfolio-outlook?*");
    await page.goto(url+"&pfView=outlook&pfFrom="+period+"&pfIds="+first.id+","+second.id);
    await (await outlook).finished();
    // Let the first paint cycle finish with the timeline still detached.
    await page.evaluate(()=>new Promise<void>(resolve=>{
      requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()));
    }));
    releaseWorkspace();
    const viewport = page.locator(".pf-time-scroll");
    await expect(viewport).toBeVisible();
    await expect.poll(()=>viewport.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
    await expect.poll(()=>viewport.evaluate(el=>{
      const selected = el.querySelector(".pf-selected-period")!;
      const label = el.querySelector(".pf-time-head > span")!;
      return Math.abs(selected.getBoundingClientRect().left - label.getBoundingClientRect().right);
    })).toBeLessThan(1);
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

    // A deliberate scroll back to the preceding quarter survives a background refresh.
    await viewport.evaluate(el=>{el.scrollLeft=0;});
    const refreshed = page.waitForResponse("**/portfolio-outlook?*");
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await refreshed;
    await expect(page.locator(".pf-outlook .prood-planning-body")).toHaveAttribute("aria-busy","false");
    await expect(viewport).toBeVisible();
    expect(await viewport.evaluate(el=>el.scrollLeft)).toBe(0);
  } finally { releaseWorkspace(); await server.close(); }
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

test("five comparisons keep the baseline pinned and restore only a private, versioned draft",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,owner,endpoint,quarter,project} = await setup(page,server);
    const user = (await api<MeResponse>(server.baseURL,"/api/v1/me",{jar:owner})).data.user.id;
    let id = 0;
    const plan = newInvestmentPlan(user,()=>String(++id));
    for (const key of ["4","5","6"]) plan.scenarios.push({id:key,name:"Option "+key,selected:["extra"]});
    plan.visible.push("4","5");
    plan.baseline = "3";
    plan.recommended = "2";
    plan.budget = 100;
    plan.items.push({id:"core",name:"Core",fixed:true,projectId:project.id,cost:150,days:[],benefit:"",proposer:""},
      {id:"extra",name:"Unpriced",fixed:false,projectId:null,cost:null,days:[],benefit:"",proposer:""});
    const save = async (revision:number,rationale:string)=>expect((await api(server.baseURL,endpoint,
      {method:"PUT",jar:owner,json:{revision,plan:{...plan,rationale}}})).status).toBe(200);
    const read = async ()=>(await api<InvestmentResponse>(server.baseURL,endpoint,{jar:owner})).data;
    await save(0,"Shared");
    await page.setViewportSize({width:1440,height:900});
    await page.goto(url+"&pfView=investment&pfQuarter="+quarter);
    const grid = page.locator(".inv-cards");
    await expect(grid.locator("[data-card]")).toHaveCount(5);
    await expect.poll(()=>grid.evaluate(n=>n.scrollWidth<=n.clientWidth)).toBe(true);
    await page.setViewportSize({width:390,height:844});
    const positions = ()=>grid.evaluate(n=>[".inv-criteria",".inv-baseline","[data-card='5']"].map(selector=>{
      const rect = n.querySelector(selector)!.getBoundingClientRect();
      return [Math.round(rect.left),Math.round(rect.right)];
    }));
    const before = await positions();
    await grid.evaluate(n=>{n.scrollLeft=n.scrollWidth;});
    const after = await positions();
    expect(after.slice(0,2)).toEqual(before.slice(0,2));
    expect(after[1]![0]).toBe(before[0]![1]);
    expect(after[2]![1]).toBeLessThanOrEqual(390);
    expect(before[2]![1]).toBeGreaterThan(390);
    await expect(grid.locator("[data-card='5'] .inv-estimate")).toContainText("Unpriced");
    const pick = page.locator("[data-inv=pick-3-extra]");
    await pick.check();
    const rename = page.locator("[data-inv=scenario-3]");
    await rename.fill("Renamed");
    await rename.blur();
    await expect(pick).toHaveAccessibleName("Renamed · Unpriced",{timeout:2000});
    const reason = page.locator("[data-inv=reason]");
    await reason.fill("Local rationale");
    await page.reload();
    await expect(reason).toHaveValue("Local rationale");
    await expect(pick).toBeChecked();
    await expect(page.locator("[data-inv=discard-draft]")).toBeVisible();
    expect((await read()).latest).toBe(1);
    await page.click("[data-inv=save]");
    await expect(page.locator("[data-inv=history]")).toHaveValue("2");
    expect((await read()).snapshot?.plan.scenarios[5]).toEqual(plan.scenarios[5]);
    await reason.fill("Conflicting draft");
    await save(2,"Other editor");
    await page.reload();
    await expect(reason).toHaveValue("Conflicting draft");
    await expect(page.locator("[data-inv=save]")).toBeDisabled();
    expect((await read()).latest).toBe(3);
    page.once("dialog",dialog=>void dialog.accept());
    await page.click("[data-inv=reload]");
    await expect(reason).toHaveValue("Other editor");
    await page.reload();
    await expect(reason).toHaveValue("Other editor");
  } finally { await server.close(); }
});

test("scenario movement follows the visible columns and leaves a pinned baseline in place",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url} = await setup(page,server);
    await page.setViewportSize({width:1440,height:900});
    await page.goto(url);
    await page.click("[data-pf-investment]");
    await page.click("[data-inv=add]");
    await page.click("[data-inv=add]");
    const cards = page.locator("[data-card]");
    const order = ()=>cards.evaluateAll(nodes=>nodes.sort((a,b)=>a.getBoundingClientRect().x-b.getBoundingClientRect().x)
      .map(node=>node.querySelector("input")!.value).join(""));
    const command = (name:string,action:string)=>
      page.locator('[data-card][aria-label="'+name+'"] [data-inv^="'+action+'-"]');
    await cards.nth(2).locator("[data-inv^=base-]").click();
    await expect.poll(order).toBe("CABDE");
    await command("B","right").click();
    await expect.poll(order,{timeout:2000}).toBe("CADBE");
    await expect(command("C","right")).toBeDisabled();
    await expect(command("A","left")).toBeDisabled();
    await page.click("[data-inv=save]");
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await page.reload();
    await expect.poll(order).toBe("CADBE");
    await page.locator("[data-inv^=show-]").last().click();
    await expect.poll(order).toBe("ADCB");
    await expect(command("C","right")).toBeEnabled();
    await page.setViewportSize({width:390,height:844});
    await expect(command("C","right")).toBeDisabled();
    await expect.poll(order).toBe("CADB");
  } finally { await server.close(); }
});

test("a live comparison conflict keeps a way to reload and rechecks access to the draft base",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {url,quarter,endpoint,owner} = await setup(page,server);
    await page.goto(url+"&pfView=investment&pfQuarter="+quarter);
    await page.click("[data-inv=add]");
    await page.click("[data-inv=add]");
    const reason = page.locator("[data-inv=reason]");
    await reason.fill("Original version");
    await page.click("[data-inv=save]");
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await reason.fill("Private edit");
    const plan = (await api<InvestmentResponse>(server.baseURL,endpoint,{jar:owner})).data.snapshot!.plan;
    expect((await api(server.baseURL,endpoint,{method:"PUT",jar:owner,json:{
      revision:1,plan:{...plan,rationale:"New shared version"},
    }})).status).toBe(200);
    const refresh = ()=>page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await refresh();
    const reload = page.locator("[data-inv=reload]");
    await expect(reload).toBeVisible();
    await page.click("[data-inv=add]");
    await expect(reload).toBeVisible({timeout:2000});
    await expect(page.locator("[data-inv=save]")).toBeDisabled();
    await expect(reason).toHaveValue("Private edit");
    await page.route("**"+endpoint+"?revision=1",route=>route.fulfill({status:404,json:{}}));
    await refresh();
    await expect(page.locator("[data-inv=reason]")).not.toHaveValue("Private edit",{timeout:3000});
    await expect(page.locator("[data-inv=reason]")).toHaveValue("New shared version");
    await page.reload();
    await expect(reason).toHaveValue("New shared version");
  } finally { await server.close(); }
});

test("a withdrawn proposal stays on its own version when the next comparison opens for review",async ({page})=>{
  const server = await startE2EServer();
  try {
    const {owner,ws,endpoint,url,quarter} = await setup(page,server);
    const me = async (jar:typeof owner)=>(await api<MeResponse>(server.baseURL,"/api/v1/me",{jar})).data.user.id;
    const reviewer = await me(await inviteUser(server,owner,ws.id,"reader@example.com","member"));
    const approver = await me(await inviteUser(server,owner,ws.id,"decider@example.com","member"));
    let id = 0;
    const plan = newInvestmentPlan(await me(owner),()=>String(++id));
    plan.readers = [reviewer,approver];
    plan.recommended = "2";
    plan.rationale = "First recommendation";
    const put = async (path:string,json:unknown)=>
      expect((await api(server.baseURL,path,{jar:owner,method:"PUT",json})).status).toBe(200);
    await put(endpoint,{revision:0,plan});
    await put(endpoint+"/workflow",{revision:1,version:0,action:"submit",reviewer,approver});
    await put(endpoint+"/workflow",{revision:1,version:1,action:"withdraw",reason:"Plan changed"});
    await put(endpoint,{revision:1,plan:{...plan,rationale:"New recommendation"}});
    await page.goto(url+"&pfView=investment&pfQuarter="+quarter);
    await expect(page.locator("[data-inv=fixed-version]")).toContainText("v1");
    await expect(page.locator(".inv-decision")).toHaveCount(0);
    await page.click("[data-inv=workflow]");
    const title = page.locator(".wf-panel > .inv-row").first();
    await expect(title).toContainText("v2");
    await expect(title).toContainText("Draft",{timeout:3000});
    await expect(title).not.toContainText("Withdrawn");
    await page.click("[data-inv=compare]");
    await page.click("[data-inv=fixed-version]");
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await expect(page.locator(".inv-decision")).toContainText("Plan changed");
    await expect(page.locator(".inv-version-info")).toContainText("Withdrawn");
    await page.click("[data-inv=review-record]");
    await expect(title).toContainText("v1");
    await expect(title).toContainText("Withdrawn");
  } finally { await server.close(); }
});
