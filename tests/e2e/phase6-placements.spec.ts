import { expect, test } from "@playwright/test";
import type { ProjectSectionResponse, WorkspaceWorkloadResponse } from "@prood/contracts";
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
    const { data: { asOfDate } } = await api<WorkspaceWorkloadResponse>(
      server.baseURL, `/api/v1/workspaces/${ws.id}/workload`, { jar });
    const task = await createTask(server, jar, primary.id, { title: "Confirm rollout", dueOn: asOfDate });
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
    const memberships = page.locator("[data-memberships]");
    await page.locator("[data-pane-group=related] > summary").click();
    await expect(memberships).toContainText("Release");
    await memberships.locator("[data-membership-add]").click();
    await expect(page.locator(`#placement-project option[value="${other.id}"]`)).toHaveCount(0);
    await page.keyboard.press("Escape");
    for (const next of ["", section.id]) {
      await memberships.locator("[data-membership-edit]").click();
      await expect(page.locator("#placement-section")).toBeEnabled();
      await page.selectOption("#placement-section", next);
      await page.click("[data-placement-dialog] button[type=submit]");
      await expect(memberships).toContainText(next ? "Release" : "No section");
    }
    await page.locator("[data-pane-group=fields] > summary").click();
    await page.selectOption("[data-task-pane-move-project]", other.id);
    await expect(page.locator("[data-move-warning]")).toContainText("Delivery");
    await page.locator("[data-task-pane-move-form] button[type=button]").click();
    await expect(page.locator("[data-move-warning]")).toBeHidden();
    const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + other.id + "&completion=incomplete&view=";
    for (const view of ["board", "timeline", "calendar"]) {
      await page.goto(url + view);
      const button = page.locator(`button[data-placement="${task.id}"]`).first();
      await expect(button).toBeVisible();
      await expect(button).not.toHaveAttribute("draggable", "true");
      if (view === "board") {
        await page.selectOption("[data-board-subgroup-by]", "completion");
        await expect(page.locator('[data-board-subgroup$=":incomplete"] [data-placement]')).toHaveCount(1);
        await expect(page.locator("[data-placement]")).toHaveCount(1);
      }
      if (view === "timeline") await expect(page.locator(`[data-timeline-bar="${task.id}"]`)).toHaveAttribute("data-due-on", asOfDate);
      if (view === "calendar") await expect(button).toHaveAttribute("data-calendar-task-day", asOfDate);
      await button.click();
      await expect(page.locator("[data-task-pane-title]")).toHaveValue(task.title);
    }
    // The workspace hint clears project-specific filters without losing completion.
    await page.goto(url + "list&status=" + other.statuses[0]!.id);
    const hint = page.locator(".prood-placement-hint");
    await expect(hint).toBeVisible();
    await hint.getByRole("button").click();
    await expect(hint).toHaveCount(0);
    await expect(page).toHaveURL(current =>
      !current.searchParams.has("status") && current.searchParams.get("completion") === "incomplete",
    );
    await expect(linked.locator('[data-list-col="dueOn"]')).toHaveText(asOfDate);
    await expect(page.locator("[data-task-count]")).toHaveAttribute("data-task-count", "1");
    await page.keyboard.press("Control+k");
    const input = page.locator("[data-search-input]");
    await input.fill("Confirm rollout");
    await page.click(".prood-search-details summary");
    await page.selectOption("[data-search-project]", other.id);
    await page.fill("[data-search-name]", "Delivery check");
    await page.click("[data-save-search]");
    await input.press("Escape");
    await page.reload();
    await expect(linked).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.click("[data-search-saved]");
    await expect(page.locator("[data-search-project]")).toHaveValue(other.id);
    await expect(page.locator("[data-search-result-id]")).toHaveCount(1);
    await page.locator(`[data-search-select="${task.id}"]`).click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue(task.title);
    await open(other.id);
    await expect(linked).toContainText("Product");
    await expect(original).toHaveCount(0);
    await linked.getByRole("button", { name: task.title }).click();
    await expect(page.locator("[data-task-pane-title]")).toHaveValue(task.title);
    const done = primary.statuses.find((s) => s.category === "done")!;
    await status.selectOption(done.id);
    await expect(page.locator("[data-task-pane-save]")).toBeHidden();
    await expect.poll(async () => (await getTask(server, jar, task.id)).task?.statusId).toBe(done.id);
    const marker = linked.locator(".prood-linked-check [role=img]");
    await expect(marker).toHaveAccessibleName("Incomplete");
    await expect(linked.locator('[data-list-col="status"]')).toHaveText("—");
    await page.locator("[data-task-pane-complete-toggle]").click();
    await expect(marker).toHaveAccessibleName("Completed");
    await expect(linked.locator('[data-list-col="status"]')).toHaveText("—");
    await timeline.locator("[data-comment-mode=markdown]").click();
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
    await page.locator("[data-pane-group=related] > summary").click();
    await memberships.locator("[data-membership-add]").click();
    await page.selectOption("#placement-project", other.id);
    await page.click("[data-placement-dialog] button[type=submit]");
    await memberships.locator("[data-membership-edit]").click();
    await page.click("[data-membership-remove]");
    await expect(memberships).not.toContainText("Delivery");
    await expect(page.locator("[data-task-pane-title]")).toHaveValue(task.title);
    await open(other.id);
    await expect(page.locator(`[data-list-group="${section.id}"]`)).toBeVisible();
    await expect(page.locator("[data-placement]")).toHaveCount(0);
  } finally {
    await server.close();
  }
});
