import { expect, test } from "@playwright/test";
import { createRealtimeHub, createSystemIdGenerator, createWorkUseCases, deliverNext } from "@prood/application";
import { getTask, startE2EServer } from "./helpers.js";
import { setupBoard } from "./phase32-board.js";

test("Studio preserves API completion rules across stop/resume and board edits trigger the published rule", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, a, url, ws, project, group, column, field } = await setupBoard(server, page);
    const rule = "finish-on-review";
    const status = project.statuses.find(s => s.category === "todo")!;
    const definition = { when: "status.changed", to: status.id, apply: true,
      action: { field: "completed", value: true } };
    await page.goto(server.baseURL + "/automation/review");
    await page.locator('[name="project"]').fill(project.id);
    await page.locator('[name="rule"]').fill(rule);
    const json = page.locator('[name="definition"]');
    await json.fill(JSON.stringify({
      when: "task.completed", action: { field: "completed", value: false },
      conditions: { combinator: "and", conditions: [
        { kind: "clause", fieldId: field.id, op: "eq", value: field.options[0]!.id },
      ] },
      extraActions: [{ type: "set_status", statusId: status.id }],
    }));
    await page.getByText("Preview rule").click();
    await expect(page.locator("#summary")).toContainText("Task is completed");
    await expect(page.locator("#summary")).toContainText("Reopen task");
    await expect(page.locator("#summary")).not.toContainText("Always");
    await expect(page.locator("#summary")).toContainText(field.id);
    await expect(page.locator("#summary")).toContainText("Set status");
    await expect(page.locator("#summary")).toContainText(status.name);
    await expect(page.locator("#summary")).toContainText("Rule may trigger itself");
    await json.fill(JSON.stringify(definition));
    await page.getByText("Preview rule").click();
    await expect(page.locator("#summary")).toContainText("Complete task");
    await expect(page.locator("#summary")).not.toContainText("Rule may trigger itself");
    await page.locator("#publish").click();
    await expect(page.locator("#feedback")).toContainText("Published revision 1.");
    await page.goto(url.replace("view=board", "view=automation"));
    await expect(page.getByTestId("automation-action-field")).toHaveValue("completed");
    await expect(page.getByTestId("automation-action-value")).toHaveValue("true");
    await expect(page.getByTestId("automation-to")).toHaveValue(status.id);
    await expect(page.getByTestId("automation-btn-publish")).toBeVisible();
    await page.getByTestId("automation-btn-stop").click();
    await page.getByTestId("automation-btn-resume").click();
    await expect(page.getByTestId("automation-btn-stop")).toBeVisible();
    const rules = await server.db.uow.run(r => r.automation.rules(project.id));
    expect(rules[0]).toMatchObject({ enabled: true, definition });
    await page.getByTestId("automation-new-rule").click();
    await expect(page.getByTestId("automation-rule-form")).toBeVisible();
    await page.goto(url);
    await group.selectOption("status");
    const card = '[data-board-card="' + a.id + '"]';
    await page.locator(card).dragTo(column(status.id));
    await expect(column(status.id).locator(card)).toBeVisible();
    expect((await getTask(server, jar, a.id)).task?.completedAt).toBeNull();

    // Use the test database and local delivery port in place of external Draflow.
    const deps = { uow: server.db.uow, idGenerator: createSystemIdGenerator(), clock: { now: () => new Date() } };
    const work = createWorkUseCases({ ...deps, realtimeHub: createRealtimeHub() });
    expect(await deliverNext(deps, ws.id, async d => {
      const run = deps.idGenerator.next("out");
      expect(d.rule).toBe(rule);
      const result = await work.executeAutomation(ws.id, d.event, rule, run, project.id, d.revision);
      expect(result.status).toBe("applied");
      return run;
    })).toBe(true);
    await page.reload();
    await group.selectOption("completion");
    await expect(column("completed").locator(card)).toBeVisible();
    expect((await getTask(server, jar, a.id)).task).toMatchObject({ statusId: status.id, completedAt: expect.any(String) });
  } finally { await page.close(); await server.close(); }
});
