import { expect, test } from "@playwright/test";
import { newInvestmentPlan } from "@prood/domain";
import type { MeResponse, PortfolioResponse } from "@prood/contracts";
import {
  USER_PASSWORD, api, bootstrapAdmin, createProject, createWorkspace, inviteUser, startE2EServer,
} from "./helpers.js";

test("a deferral ends the proposal and the next decision compares against its frozen revision", async ({ page }) => {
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
    const endpoint = root + "/" + portfolio.id + "/investments/2026-Q1";
    const submit = async (revision: number, version: number) => {
      const put = async (path: string, jar: typeof owner, json: unknown) =>
        expect((await api(server.baseURL, path, { method: "PUT", jar, json })).status).toBe(200);
      await put(endpoint, owner, { revision: revision - 1, plan });
      await put(endpoint + "/workflow", owner, { action: "submit", revision, version, ...actors });
      await put(endpoint + "/workflow", reviewer, { action: "review", revision, version: version + 1 });
    };
    await submit(1, 0);
    expect((await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email, password: USER_PASSWORD },
    })).ok()).toBe(true);
    const open = async () => {
      await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=home");
      await page.click("[data-investment-notice=decision]");
      await expect(page.locator("[data-flow=defer]")).toBeVisible();
    };
    const base = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
    const kpi = page.locator("[data-workbench-kpi=approvals] .prood-home-kpi-value");
    let outage = true;
    await page.route("**/investment-queue",route => outage ?
      route.fulfill({status:503,json:{}}) : route.continue());
    await page.goto(base+"&view=inbox");
    await expect(page.locator("[data-investment-retry]")).toBeVisible();
    await expect(page.locator(".prood-inbox-notifications")).not.toContainText("No inbox items.");
    await page.goto(base+"&view=home");
    await expect(page.locator("[data-investment-retry]")).toBeVisible();
    await expect(kpi).toHaveText("—");
    // Keep background focus/SSE refreshes offline until the actual retry click.
    await page.exposeFunction("restoreQueue",()=>{ outage=false; });
    await page.evaluate(()=>{
      document.addEventListener("click",event=>{
        if (event.target instanceof Element && event.target.closest("[data-investment-retry]"))
          void Reflect.get(window,"restoreQueue")();
      },true);
    });
    await page.click("[data-investment-retry]");
    await expect(kpi).toHaveText("1");
    const decision = page.locator("[data-investment-notice=decision]");
    await decision.click();
    await expect(page.locator("[data-flow=defer]")).toBeVisible();
    const link = page.url();
    await page.reload();
    await expect(page.locator("[data-flow=defer]")).toBeVisible();
    await page.click("[data-inv=close]");
    await expect(page).not.toHaveURL(/investment=/);
    await expect(decision).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(/view=inbox/);
    // Direct links must close in place without going back to Inbox.
    await page.goto(link);
    await expect(page.locator("[data-flow=defer]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page).not.toHaveURL(/investment=/);
    await expect(page).toHaveURL(/view=home/);
    await open();
    await page.click("[data-flow=defer]");
    await expect(page.locator("[data-flow=reason]")).toBeFocused();
    await page.fill("[data-flow=reason]", "Wait for capacity");
    page.once("dialog", dialog => void dialog.accept());
    await page.click("[data-flow=defer]");
    await expect(page.locator(".wf-panel")).toContainText("Wait for capacity");
    await expect(page.locator("[data-flow=roadmap]")).toHaveCount(0);
    await page.click("[data-inv=close]");
    await expect(page).not.toHaveURL(/investment=/);
    await expect(page.locator("[data-investment-notice=decision]")).toHaveCount(0);
    plan.recommended = "3";
    plan.items.push({ ...plan.items[0]!, name: "Training", id: "training", cost: 500000 });
    await submit(2, 3);
    await open();
    const changes = page.locator(".wf-diff");
    for (const text of ["v1 → v2", "B → C", "Training", "3,000,000", "3,500,000"]) {
      await expect(changes).toContainText(text);
    }
    await page.click(".wf-panel details summary");
    await page.locator("[data-flow=version]").last().click();
    await expect(page.locator("[data-inv=history]")).toHaveValue("1");
    await expect(page.locator(".inv-cards")).not.toContainText("Training");
  } finally {
    await server.close();
  }
});
