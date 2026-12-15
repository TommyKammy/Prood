import { expect, test } from "@playwright/test";
import { newInvestmentPlan } from "@prood/domain";
import type { MeResponse, PortfolioResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, api, bootstrapAdmin, createProject, createWorkspace, inviteUser, startE2EServer,
} from "./helpers.js";

test("a new owner can resubmit without old reader access and admins can recover a missing source", async ({ page, browser }) => {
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
    await put(endpoint+"/workflow",reviewer,{revision:1,version:1,action:"return",reason:"Old private feedback"});
    const replacement = "replacement@example.com";
    plan.owner = await me(await inviteUser(server,owner,ws.id,replacement,"member"));
    plan.rationale = "Revised rationale";
    await put(endpoint,owner,{revision:1,plan});
    const url = server.baseURL+"/?workspace="+ws.id+"&project="+project.id+"&view=portfolios&portfolio="+portfolio.id;
    expect((await page.request.post(server.baseURL+"/api/auth/sign-in/email",{
      headers:{origin:server.baseURL},data:{email:replacement,password:USER_PASSWORD},
    })).ok()).toBe(true);
    await page.goto(url);
    await page.click("[data-pf-investment]");
    await page.click("[data-inv=workflow]");
    await expect(page.locator(".wf-panel")).toContainText("The prior submission is restricted");
    await page.selectOption("[data-flow=reviewer]",actors.reviewer);
    await page.selectOption("[data-flow=approver]",actors.approver);
    await page.click("[data-flow=submit]");
    await expect(page.locator("[data-flow=withdraw]")).toBeVisible();
    await expect(page.locator(".wf-panel")).not.toContainText("Old private feedback");
    await expect(page.locator("[data-pf-recovery]")).toHaveCount(0);
    // Legacy data can contain a deleted reference that cannot be created via the API anymore.
    await server.db.kysely.updateTable("projects").set({deleted_at:new Date().toISOString()}).where("id","=",source.id).execute();
    const admin = await browser.newPage();
    try {
      expect((await admin.request.post(server.baseURL+"/api/auth/sign-in/email",{
        headers:{origin:server.baseURL},data:{email:ADMIN_EMAIL,password:ADMIN_PASSWORD},
      })).ok()).toBe(true);
      // Finish the rollup after the admin opens the menu, forcing a redraw.
      await admin.route("**/portfolios/*/rollup*", async route => {
        await admin.locator(".pf-admin[open]").waitFor();
        await route.continue();
      }, { times: 1 });
      await admin.goto(url);
      await admin.click(".pf-admin summary");
      await expect(admin.getByTestId("portfolio-rollup-table")).toBeVisible();
      await expect(admin.locator("[data-pf-recovery]")).toBeVisible();
      await admin.click("[data-pf-recovery]");
      await expect(admin.locator("dialog[open]")).toContainText(quarter);
      await expect(admin.locator("dialog[open]")).not.toContainText("Revised rationale");
      admin.once("dialog",d=>void d.accept());
      await admin.click("dialog[open] button[type=submit]");
      await expect(admin.locator("dialog[open]")).toHaveCount(0);
      const res = await api<{pending:unknown[]}>(server.baseURL,root+"/"+portfolio.id+"/investment-recovery",{jar:owner});
      expect(res.data.pending).toEqual([]);
    } finally { await admin.close(); }
  } finally { await server.close(); }
});
