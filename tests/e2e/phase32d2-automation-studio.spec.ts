import { expect, test, type Page } from "@playwright/test";
import { createRealtimeHub, createSystemIdGenerator, createWorkUseCases, deliverNext } from "@prood/application";
import { api, createTask, getTask, patchTask, startE2EServer } from "./helpers.js";
import { setupBoard } from "./phase32-board.js";
import type { CustomFieldDefinitionResponse } from "@prood/contracts";

function studio(page: Page) {
  const control = (id: string) => page.getByTestId("automation-" + id);
  const template = async (id: string) => {
    const gallery = control("template-gallery");
    if (!(await gallery.evaluate(el => el.hasAttribute("open")))) await gallery.locator("summary").click();
    await control("template-apply-" + id).click();
  };
  return { control, template };
}

test("completion templates, dry-run, publication, editing and duplication preserve explicit false", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, a, b, done, jar, project } = await setupBoard(server, page);
    const { control, template } = studio(page);
    const rules = () => server.db.uow.run(r => r.automation.rules(project.id));
    await page.goto(url.replace("view=board", "view=automation"));
    await template("status-complete");
    await expect(control("when")).toHaveValue("status.changed");
    await expect(control("to")).toHaveValue(done.id);
    await expect(control("action-field")).toHaveValue("completed");
    await expect(control("action-value")).toHaveValue("true");
    await expect(control("apply")).not.toBeChecked();
    await expect(control("add-set-completion")).toBeDisabled();
    await expect(control("add-approval")).toBeDisabled();

    await control("when").selectOption("manual");
    await control("rule-name").fill("finish-task");
    await control("apply").check();
    await control("sample-task").selectOption(a.id);
    await control("btn-preview").click();
    await expect(control("dry-run-diff")).toContainText(/Incomplete|未完了/);
    await expect(control("dry-run-diff")).not.toContainText("false");
    expect((await getTask(server, jar, a.id)).task?.completedAt).toBeNull();
    expect(await rules()).toHaveLength(0);
    await control("btn-publish").click();
    await expect(control("rule-item-finish-task")).toBeVisible();
    expect((await rules())[0]?.definition).toMatchObject({
      when: "manual", apply: true, action: { field: "completed", value: true },
    });
    await control("action-value").selectOption("false");
    await control("sample-task").selectOption(b.id);
    await control("btn-preview").click();
    await expect(control("dry-run-diff")).toContainText(/Incomplete|未完了/);
    await control("btn-publish").click();
    await expect(control("rule-item-finish-task")).toContainText("v2");
    await page.reload();
    await expect(control("action-value")).toHaveValue("false");
    await control("btn-duplicate").click();
    await expect(control("rule-name")).toHaveValue(/copy/);
    await expect(control("action-value")).toHaveValue("false");
    await control("when").selectOption("task.completed");
    await expect(control("conflict-warnings")).toBeVisible();
    await control("action-value").selectOption("true");
    await expect(control("conflict-warnings")).toHaveCount(0);
    expect(await rules()).toMatchObject([{ revision: 2, definition: { action: { field: "completed", value: false } } }]);
    expect((await getTask(server, jar, b.id)).task?.completedAt).not.toBeNull();
  } finally { await page.close(); await server.close(); }
});

test("reopen and completion templates target the right status, compound actions round-trip safely", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, b, done, project } = await setupBoard(server, page);
    const { control, template } = studio(page);
    await page.goto(url);
    await page.click("[data-nav-view=settings]");
    await page.click('[data-settings-category="profile"]');
    await page.click('[data-locale-option="ja"]');
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await page.goto(url.replace("view=board", "view=automation"));
    await template("reopen-status");
    await expect(control("summary")).toContainText("タスクを未完了に戻したとき");
    await expect(control("rule-name")).toHaveValue("再開時に進行中へ戻す");
    await expect(control("when")).toHaveValue("task.reopened");
    await expect(control("action-value")).toHaveValue(project.statuses.find(s => s.category === "in_progress")!.id);
    await template("completion-status");
    await expect(control("when")).toHaveValue("task.completed");
    await expect(control("action-value")).toHaveValue(done.id);
    await control("add-approval").click();
    await expect(control("add-set-completion")).toBeDisabled();
    await expect(control("action-field").locator('option[value="completed"]')).toBeDisabled();
    await control("compound-remove-0").click();
    await control("add-set-completion").click();
    await control("compound-completion-0").selectOption("false");
    await expect(control("add-approval")).toBeDisabled();
    await expect(control("add-set-completion")).toBeDisabled();
    await expect(control("conflict-warnings")).toBeVisible();
    await control("when").selectOption("manual");
    await control("sample-task").selectOption(b.id);
    await control("btn-preview").click();
    await expect(control("sim-action-set_completion")).toContainText("完了 → 未完了");
    await control("btn-publish").click();
    await expect(control("rule-item-tpl_completion_status")).toBeVisible();
    await page.reload();
    await expect(control("compound-completion-0")).toHaveValue("false");
    expect((await server.db.uow.run(r => r.automation.rules(project.id)))[0]?.definition).toMatchObject({
      action: { field: "statusId", value: done.id }, extraActions: [{ type: "set_completion", completed: false }],
    });
  } finally { await page.close(); await server.close(); }
});

test("review template binds only the approved option and cannot fall back to an unrelated field", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, root, jar, project } = await setupBoard(server, page);
    const { control, template } = studio(page);
    await page.goto(url.replace("view=board", "view=automation"));
    await control("template-gallery").locator("summary").click();
    await expect(control("template-apply-review-complete")).toBeDisabled();
    const review = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Review", fieldType: "single_select",
        options: [{ label: "未承認" }, { label: "承認済み" }] },
    })).data.field;
    await page.reload();
    await template("review-complete");
    await expect(control("trigger-cf-field")).toHaveValue(review.id);
    await expect(control("conditions").locator('select[id^="auto-cond-val-"]')).toHaveValue(review.options[1]!.id);
    await control("btn-publish").click();
    await expect(control("rule-item-tpl_review_complete")).toBeVisible();
    const saved = (await server.db.uow.run(r => r.automation.rules(project.id)))[0]!.definition;
    expect(saved.apply ?? false).toBe(false);
    expect(saved).toMatchObject({
      when: "custom_field.changed", triggerFieldId: review.id, triggerChangeKind: "set",
      conditions: { conditions: [{ fieldId: review.id, op: "eq", value: review.options[1]!.id }] },
      action: { field: "completed", value: true },
    });
  } finally { await page.close(); await server.close(); }
});

test("an enabled Studio rule completes a task on status change and shows a localized history entry", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, jar, ws, project, done } = await setupBoard(server, page);
    const { control, template } = studio(page);
    const open = project.statuses.find(s => s.category === "todo")!.id;
    const task = await createTask(server, jar, project.id, { title: "Ready to ship", statusId: open });
    await page.goto(url.replace("view=board", "view=automation"));
    await template("status-complete");
    await control("apply").check();
    await control("reversible").check();
    await control("btn-publish").click();
    await expect(control("rule-item-tpl_status_complete")).toBeVisible();
    await template("completion-status");
    await expect(control("conflict-warnings")).toContainText(/Complete by status|ステータスに合わせて完了/);
    const patch = await patchTask(server, jar, task.id, { expectedVersion: task.version, statusId: done.id });
    expect(patch.status).toBe(200);
    expect(patch.task?.completedAt).toBeNull();
    const deps = { uow: server.db.uow, idGenerator: createSystemIdGenerator(), clock: { now: () => new Date() } };
    const work = createWorkUseCases({ ...deps, realtimeHub: createRealtimeHub() });
    const execute = async (expected: "applied" | "skipped") => {
      expect(await deliverNext(deps, ws.id, async d => {
        const run = deps.idGenerator.next("out");
        expect(d.rule).toBe("tpl_status_complete");
        expect((await work.executeAutomation(ws.id, d.event, d.rule, run, project.id, d.revision)).status).toBe(expected);
        return run;
      })).toBe(true);
    };
    await execute("applied");
    expect((await getTask(server, jar, task.id)).task).toMatchObject({ completedAt: expect.any(String), statusId: done.id });
    await control("history-toggle").click();
    const history = control("history-list");
    const event = (name: string) => history.locator("li").filter({ has: page.locator('[title="' + name + '"]') });
    const forward = /Incomplete → Completed|未完了 → 完了/;
    await expect(event("automation.applied")).toContainText(forward);
    await history.locator('[data-testid^="automation-history-undo-"]').click();
    await expect(event("automation.undo")).toBeVisible();
    expect((await getTask(server, jar, task.id)).task?.completedAt).toBeNull();
    await expect(event("automation.undo")).toContainText(/Completed → Incomplete|完了 → 未完了/);
    await expect(history.getByText(forward)).toHaveCount(1);

    // A stale run carries its proposed value in the receipt but never wrote it.
    const delayed = await createTask(server, jar, project.id, { title: "Delayed", statusId: open });
    const move = await patchTask(server, jar, delayed.id, { expectedVersion: delayed.version, statusId: done.id });
    expect(move.status).toBe(200);
    expect((await patchTask(server, jar, delayed.id, {
      expectedVersion: move.task!.version, title: "Edited after delivery",
    })).status).toBe(200);
    await execute("skipped");
    await control("history-refresh").click();
    await expect(event("automation.skipped")).toBeVisible();
    await expect(event("automation.skipped")).not.toContainText(forward);
    expect((await getTask(server, jar, delayed.id)).task?.completedAt).toBeNull();
  } finally { await page.close(); await server.close(); }
});

test("a missing target in an API completion rule is never replaced with the first custom field", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { url, root, jar, me, project, field } = await setupBoard(server, page);
    const { control } = studio(page);
    const target = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
      jar, method: "POST", json: { name: "Confirmation", fieldType: "text" },
    })).data.field;
    const definition = { when: "task.completed", apply: true,
      action: { field: "customField", fieldId: target.id, value: null } };
    expect((await api(server.baseURL, root + "/automation/clear-confirmation", {
      jar, method: "POST", json: { op: "publish", revision: 0, delegate: me, definition },
    })).status).toBe(200);
    // Simulate a definition that still references a field absent from the current catalog.
    await page.route("**" + root + "/automation/studio", async route => {
      if (route.request().postDataJSON().op !== "options") return route.continue();
      const response = await route.fetch();
      const options = await response.json();
      await route.fulfill({ response, json: { ...options, customFields: [field] } });
    });
    await page.goto(url.replace("view=board", "view=automation"));
    await expect(control("when")).toHaveValue("task.completed");
    await control("btn-publish").click();
    await expect(control("alert")).toBeVisible();
    expect(await server.db.uow.run(r => r.automation.rules(project.id))).toMatchObject([{ revision: 1, definition }]);
    await control("action-cf-field").selectOption(field.id);
    await expect(control("action-cf-field")).toHaveValue(field.id);
  } finally { await page.close(); await server.close(); }
});
