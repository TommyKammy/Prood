import { expect, test, type Page } from "@playwright/test";
import type { PortfolioResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createWorkspace, startE2EServer,
} from "./helpers.js";

const by = (page: Page, key: string) => page.locator('[data-inv="' + key + '"]');
const cards = (page: Page) => page.locator("[data-card]");

async function setup(page: Page, server: Awaited<ReturnType<typeof startE2EServer>>) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "制作チーム", "studio");
  const project = await createProject(server, jar, ws.id, "リリース準備");
  const result = await api<PortfolioResponse>(server.baseURL, "/api/v1/workspaces/" + ws.id + "/portfolios",
    { jar, method: "POST", json: { name: "プロダクト戦略", projectIds: [project.id] } });
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id +
    "&view=portfolios&portfolio=" + result.data.portfolio.id;
  const response = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
    headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(response.ok()).toBe(true);
  await page.goto(url);
  await page.click("[data-pf-investment]");
  await expect(cards(page)).toHaveCount(3);
  return { project, url };
}

test("quarterly investment compares fixed work and monthly capacity, preserves versions and resets carry-over", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { project, url } = await setup(page, server);
    const click = (key: string) => by(page,key).click();
    const fill = (key: string, value: string) => by(page,key).fill(value);
    const grid = cards(page);
    await click("close");
    await page.click("[data-nav-view=settings]");
    await page.click('[data-settings-category="profile"]');
    await page.click("[data-locale-toggle]");
    await expect(page.locator("html")).toHaveAttribute("lang","ja");
    await page.goto(url);
    await page.click("[data-pf-investment]");
    await click("settings");
    await fill("budget","1000");
    await click("resources");
    await click("add-role");
    await fill("role-0","DB担当");
    for (let i = 0; i < 3; i++) await fill("capacity-0-" + i, "18");
    await click("ledger");
    const ids: string[] = [];
    for (const [i,name] of ["基盤更改","申請自動化","顧客分析"].entries()) {
      await click("add-item");
      const id = (await page.locator("[data-inv-item]").nth(i).getAttribute("data-inv-item"))!;
      ids.push(id);
      await fill("name-" + id, name);
      await fill("cost-" + id, ["600","400","300"][i]!);
      await fill("proposer-" + id,"企画部");
      await fill("benefit-" + id,["保守期限までに基盤を移行","申請処理を平均5日から2日に短縮","レポート集計を月20時間短縮"][i]!);
      for (const [j,v] of [[12,8,4],[10,1,1],[6,4,1]][i]!.entries()) {
        await fill("days-" + id + "-0-" + j,String(v));
      }
      if (!i) {
        await by(page,"source-" + id).selectOption(project.id);
        await click("fixed-" + id);
      }
    }
    await click("compare");
    for (const card of await grid.all()) await expect(card.locator("input[type=checkbox]").first()).toBeDisabled();
    await grid.nth(0).locator("input[type=checkbox]").nth(1).check();
    await grid.nth(1).locator("input[type=checkbox]").nth(2).check();
    await grid.nth(2).locator("[data-inv^=base-]").click();
    await grid.nth(1).locator("[data-inv^=rec-]").click();
    await expect(grid.nth(0)).toContainText("不足 4");
    await expect(grid.nth(1)).toContainText("余力なし");
    await expect(grid.nth(1)).toContainText("+300万円");
    await expect(grid.nth(2)).toContainText("余力 6");
    await fill("reason","B案は予算内で月20時間の削減を見込める。");
    await click("save");
    await expect(by(page,"history")).toHaveValue("1");
    await grid.nth(1).locator("input[type=checkbox]").nth(1).check();
    await expect(grid.nth(1)).toContainText("予算超過 300万円");
    await expect(grid.nth(1)).toContainText("不足 10");
    await click("save");
    await expect(by(page,"history")).toHaveValue("2");
    await by(page,"history").selectOption("1");
    await expect(grid.nth(1)).toContainText("余力なし");
    await expect(by(page,"save")).toHaveCount(0);
    await expect(by(page,"reason")).toHaveValue("B案は予算内で月20時間の削減を見込める。");
    await click("next");
    await click("ledger");
    await click("carry");
    await click("carry-" + ids[0]);
    await expect(by(page,"name-" + ids[0])).toHaveValue("基盤更改");
    await expect(by(page,"cost-" + ids[0])).toHaveValue("");
    await expect(by(page,"source-" + ids[0])).toHaveValue(project.id);
    await click("resources");
    await click("add-role");
    await click("ledger");
    await expect(by(page,"days-" + ids[0] + "-0-0")).toHaveValue("");
  } finally { await server.close(); }
});

test("six stored scenarios with independent copies, two to five visible and stable ordering on reload", async ({ page }) => {
  const server = await startE2EServer();
  try {
    await setup(page,server);
    const grid = cards(page);
    const click = (key: string) => by(page,key).click();
    await click("ledger");
    await click("add-item");
    await page.fill("[data-inv^=name-]","Automation");
    await click("compare");
    await grid.first().locator("input[type=checkbox]").check();
    await grid.first().locator("[data-inv^=copy-]").click();
    await grid.last().locator("input[type=checkbox]").uncheck();
    await expect(grid.first().locator("input[type=checkbox]")).toBeChecked();
    await grid.last().locator("[data-inv^=scenario-]").fill("Independent");
    await grid.last().locator("[data-inv^=left-]").click();
    await click("add");
    await click("add");
    const choices = page.locator("[data-inv^=show-]");
    await expect(choices).toHaveCount(6);
    await expect(grid).toHaveCount(5);
    await expect(choices.last()).toBeDisabled();
    await choices.first().click();
    await choices.last().click();
    await expect(grid.first()).toContainText("Baseline");
    await grid.nth(1).locator("[data-inv^=rec-]").click();
    await choices.nth(3).click();
    await expect(page.locator(".inv-rec")).toHaveCount(0);
    await choices.nth(2).click();
    await choices.nth(4).click();
    await expect(grid).toHaveCount(2);
    await expect(choices.last()).toBeDisabled();
    await click("save");
    await expect(by(page,"history")).toHaveValue("1");
    const order = await grid.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-card")));
    await page.reload();
    await page.click("[data-pf-investment]");
    await expect(grid).toHaveCount(2);
    expect(await grid.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-card")))).toEqual(order);
    await choices.nth(3).click();
    await expect(grid.last().locator("[data-inv^=scenario-]")).toHaveValue("Independent");
    page.once("dialog", dlg => void dlg.accept());
    await grid.last().locator("[data-inv^=delete-]").click();
    await expect(choices).toHaveCount(5);
    await page.setViewportSize({ width:390, height:844 });
    expect(await page.locator(".inv-content").evaluate(n => n.scrollWidth <= n.clientWidth)).toBe(true);
  } finally { await server.close(); }
});

test("concurrent investment edits preserve the local draft and require explicit reload", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url } = await setup(page, server);
    await by(page, "reason").fill("Initial proposal");
    await by(page, "save").click();
    await expect(by(page, "history")).toHaveValue("1");
    const other = await page.context().newPage();
    await other.goto(url);
    await other.click("[data-pf-investment]");
    await expect(by(other, "history")).toHaveValue("1");
    await by(page, "reason").fill("Unsaved local text");
    await by(other, "reason").fill("Latest proposal");
    await by(other, "save").click();
    await expect(by(other, "history")).toHaveValue("2");
    await by(page, "save").click();
    await expect(by(page, "reload")).toBeVisible();
    await expect(by(page, "reason")).toHaveValue("Unsaved local text");
    page.once("dialog", dlg => void dlg.accept());
    await by(page, "reload").click();
    await expect(by(page, "reason")).toHaveValue("Latest proposal");
    await expect(by(page, "history")).toHaveValue("2");
    await other.close();
  } finally { await server.close(); }
});
