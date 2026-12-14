import { expect, test } from "@playwright/test";
import type { ProjectSectionResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask, createWorkspace,
  getTask, startE2EServer,
} from "./helpers.js";

test("a linked section opens the original task, shares completion and comments, and detaches independently", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Placements", "placements");
    const primary = await createProject(server, jar, ws.id, "Product");
    const other = await createProject(server, jar, ws.id, "Delivery");
    const task = await createTask(server, jar, primary.id, { title: "Confirm rollout" });
    const { data: { section } } = await api<ProjectSectionResponse>(
      server.baseURL, `/api/v1/projects/${other.id}/sections`,
      { method: "POST", jar, json: { name: "Release" } },
    );
    const login = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.ok()).toBe(true);
    const open = (id: string) => page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${id}&view=list`);
    const original = page.locator(`[data-task-row="${task.id}"] [data-list-open-task]`);
    const linked = page.locator(`[data-list-group="${section.id}"] [data-placement="${task.id}"]`);
    const timeline = page.locator("[data-task-pane] timeline-kit");
    const status = page.locator("[data-task-pane-status]");
    await open(primary.id);
    await original.click();
    await page.click("[data-task-pane-more]");
    await page.click("[data-task-pane-place]");
    await page.selectOption("#placement-project", other.id);
    await page.selectOption("#placement-section", section.id);
    await page.click("[data-placement-dialog] button[type=submit]");
    await expect(page.locator("[data-placement-dialog]")).toHaveCount(0);
    await open(other.id);
    await expect(linked).toContainText("Product");
    await expect(original).toHaveCount(0);
    await linked.getByRole("button", { name: task.title }).click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue(task.title);
    const done = primary.statuses.find((s) => s.category === "done")!;
    await status.selectOption(done.id);
    await page.click("[data-task-pane-save]");
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.statusId).toBe(done.id);
    await expect(linked).toContainText("Completed");
    await timeline.locator("[part~='composer'] textarea").fill("Reviewed in Delivery");
    await timeline.locator("[part~='submit-button']").click();
    await expect(timeline.locator("[part~='comment']")).toHaveCount(1);
    await open(primary.id);
    await original.click();
    await expect(status).toHaveValue(done.id);
    await expect(timeline.locator("[part~='comment']")).toContainText("Reviewed in Delivery");
    await open(other.id);
    await linked.locator("[data-placement-remove]").click();
    await expect(linked).toHaveCount(0);
    await page.reload();
    await expect(page.locator(`[data-list-group="${section.id}"]`)).toBeVisible();
    await expect(linked).toHaveCount(0);
    await open(primary.id);
    await original.click();
    await expect(timeline.locator("[part~='comment']")).toHaveCount(1);
  } finally {
    await server.close();
  }
});
