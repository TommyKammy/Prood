import { expect, test, type Page } from "@playwright/test";
import {
  createRealtimeHub, createSystemIdGenerator, createWorkUseCases, deliverNext, type RuleDefinition,
} from "@prood/application";
import { api, createTask, getTask, patchTask, startE2EServer, type E2EServer } from "./helpers.js";
import { setupBoard } from "./phase32-board.js";

async function linkedProject(server: E2EServer, page: Page) {
  const board = await setupBoard(server, page);
  const { ws, project, me, root, jar, url, done } = board;
  const active = project.statuses.find(s => s.category === "in_progress")!;
  const rules: Record<string, RuleDefinition> = {
    finish: { when: "status.changed", to: done.id, action: { field: "completed", value: true } },
    resume: { when: "status.changed", to: active.id, action: { field: "completed", value: false } },
    closed: { when: "task.completed", action: { field: "statusId", value: done.id } },
    reopened: { when: "task.reopened", action: { field: "statusId", value: active.id } },
  };
  const post = (rule: string, json: object) => api(server.baseURL, root + "/automation/" + rule,
    { jar, method: "POST", json });
  for (const [rule, definition] of Object.entries(rules)) {
    expect((await post(rule, { op: "publish", revision: 0, delegate: me,
      definition: { ...definition, apply: true, reversible: true } })).status).toBe(200);
  }

  // Drive the delivery boundary locally. The browser receives changes via the real SSE stream.
  const deps = { uow: server.db.uow, idGenerator: createSystemIdGenerator(), clock: { now: () => new Date() } };
  const work = createWorkUseCases({ ...deps, realtimeHub: createRealtimeHub() });
  async function drain() {
    const runs: { rule: string; status: string; run: string; task: string }[] = [];
    while (await deliverNext(deps, ws.id, async delivery => {
      expect(runs.length).toBeLessThan(8);
      const run = deps.idGenerator.next("out");
      const result = await work.executeAutomation(ws.id, delivery.event, delivery.rule, run, project.id, delivery.revision);
      runs.push({ rule: delivery.rule, status: result.status, run, task: delivery.proposal.task });
      return run;
    })) { /* drain downstream deliveries */ }
    return runs;
  }
  const seed = (title: string) => createTask(server, jar, project.id, { title, statusId: active.id });
  const read = async (id: string) => (await getTask(server, jar, id)).task!;
  const list = url.replace("view=board", "view=list");
  const row = (id: string) => page.locator('[data-task-row="' + id + '"]');
  return { ...board, active, post, drain, seed, read, list, row };
}

test("list, open detail and board reflect two-way rules and undo without a reload", async ({ page }) => {
  const server = await startE2EServer();
  const other = await page.context().newPage();
  try {
    const { url, list, row, done, active, drain, seed, createView, post, read } = await linkedProject(server, page);
    const task = await seed("Sync across views");
    const tab = await createView({ groupBy: "completion" });
    await page.goto(list);
    await other.goto(url + "&viewTab=" + tab.id);
    const card = (column: string) => other.locator('[data-board-column="' + column + '"] [data-board-card="' + task.id + '"]');
    const check = row(task.id).locator("[data-task-complete-toggle]");
    const status = row(task.id).locator("[data-task-status]");
    await expect(card("incomplete")).toBeVisible();
    await status.locator("button").click();
    await status.locator("select").selectOption(done.id);
    await expect.poll(() => read(task.id)).toMatchObject({ statusId: done.id, completedAt: null });
    await row(task.id).locator("[data-list-open-task]").click();
    const paneCheck = page.locator("[data-task-pane-complete-toggle]");
    const paneStatus = page.locator("[data-task-pane-status]");
    await expect(paneCheck).toHaveAttribute("aria-pressed", "false");
    const runs = await drain();
    expect(runs).toMatchObject([{ rule: "finish", status: "applied" }, { rule: "closed", status: "skipped" }]);
    await expect(paneCheck).toHaveAttribute("aria-pressed", "true");
    await expect(check).toHaveAttribute("aria-pressed", "true");
    await expect(card("completed")).toBeVisible();

    await paneCheck.click();
    await expect.poll(() => read(task.id)).toMatchObject({ completedAt: null });
    expect(await drain()).toMatchObject([{ rule: "reopened", status: "applied" }, { rule: "resume", status: "skipped" }]);
    await expect(paneStatus).toHaveValue(active.id);
    await expect(status).toHaveText(active.name);
    await expect(card("incomplete")).toBeVisible();
    expect((await post("finish", { op: "undo", run: runs[0]!.run })).status).toBe(409);

    await card("incomplete").dragTo(other.locator('[data-board-column="completed"]'));
    await expect(card("completed")).toBeVisible();
    const moved = await drain();
    expect(moved).toMatchObject([{ rule: "closed", status: "applied" }, { rule: "finish", status: "skipped" }]);
    await expect(paneStatus).toHaveValue(done.id);
    await expect(paneCheck).toHaveAttribute("aria-pressed", "true");
    expect((await post("closed", { op: "undo", run: moved[0]!.run })).status).toBe(200);
    expect(await drain()).toEqual([]);
    await expect(paneStatus).toHaveValue(active.id);
    await expect(status).toHaveText(active.name);
    await expect(card("completed")).toBeVisible();
    await page.reload();
    await expect(paneStatus).toHaveValue(active.id);
    await expect(paneCheck).toHaveAttribute("aria-pressed", "true");

    await page.goto(url.replace("view=board", "view=automation"));
    await page.getByTestId("automation-history-toggle").click();
    const history = page.getByTestId("automation-history-list");
    const undo = history.locator("li").filter({ has: page.locator('[title="automation.undo"]') });
    await expect(undo).toContainText(done.name + " → " + active.name);
    await expect(history.getByText(active.name + " → " + done.name, { exact: false })).toHaveCount(1);
  } finally { await other.close(); await page.close(); await server.close(); }
});

test("pending approval blocks completion from list, pane, bulk and status automation", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, row, seed, read, list, drain, done, url } = await linkedProject(server, page);
    const task = await seed("Approval required");
    const other = await seed("Ready");
    expect((await api(server.baseURL, "/api/v1/tasks/" + task.id + "/approvals", {
      method: "POST", jar, json: { note: "Review before shipping" },
    })).status).toBe(201);
    await page.goto(list);
    const pending = row(task.id);
    await expect(pending.locator("[data-approval-badge=pending]")).toBeVisible();
    await pending.locator("[data-list-grip]").click();
    await row(other.id).locator("[data-list-grip]").click({ modifiers: ["ControlOrMeta"] });
    await expect(page.locator("[data-bulk-complete]")).toBeDisabled();
    await page.locator("[data-bulk-more]").click();
    await expect(page.locator("[data-bulk-reopen]")).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await pending.locator("[data-task-complete-toggle]").click();
    await page.locator("[data-task-pane-complete-toggle]").click();
    await expect(page.locator("[data-pane-group=requests] > summary")).toBeFocused();
    await page.locator("[data-task-pane-status]").click();
    await page.locator('[data-quick-choice="' + done.id + '"]').click();
    await expect.poll(() => read(task.id)).toMatchObject({ statusId: done.id, approvalStatus: "pending" });
    expect(await drain()).toMatchObject([{ rule: "finish", status: "skipped" }]);
    expect(await read(task.id)).toMatchObject({ statusId: done.id, completedAt: null, approvalStatus: "pending" });
    await page.goto(url.replace("view=board", "view=automation"));
    await page.getByTestId("automation-history-toggle").click();
    await expect(page.getByTestId("automation-history-list")).toContainText("Skipped while awaiting approval");
  } finally { await page.close(); await server.close(); }
});

test("Studio undoes a compound completion and shows each final transition once", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { seed, post, me, done, active, url, read, drain } = await linkedProject(server, page);
    const task = await seed("Complete and move");
    expect((await post("both", { op: "publish", revision: 0, delegate: me, definition: {
      when: "manual", apply: true, reversible: true, action: { field: "completed", value: true },
      extraActions: [{ type: "set_status", statusId: done.id }],
    } })).status).toBe(200);
    expect((await post("both", { op: "start", task: task.id })).status).toBe(200);
    const runs = await drain();
    expect(runs.filter(r => r.status === "applied").map(r => r.rule)).toEqual(["both"]);
    expect(runs.filter(r => r.status === "skipped").map(r => r.rule).sort()).toEqual(["closed", "finish"]);
    expect(await read(task.id)).toMatchObject({ statusId: done.id, completedAt: expect.any(String) });
    await page.goto(url.replace("view=board", "view=automation"));
    await page.getByTestId("automation-history-toggle").click();
    const history = page.getByTestId("automation-history-list");
    const event = (name: string) => history.locator("li").filter({ has: page.locator('[title="' + name + '"]') });
    await expect(event("automation.applied")).toContainText("Incomplete → Completed");
    await expect(event("automation.applied")).toContainText(active.name + " → " + done.name);
    await history.locator('[data-testid^="automation-history-undo-"]').click();
    await expect(event("automation.undo")).toContainText("Completed → Incomplete");
    await expect(event("automation.undo")).toContainText(done.name + " → " + active.name);
    await expect(history.getByText(active.name + " → " + done.name)).toHaveCount(1);
    expect(await read(task.id)).toMatchObject({ statusId: active.id, completedAt: null });
    expect(await drain()).toEqual([]);
  } finally { await page.close(); await server.close(); }
});

test("assignment and completion history agree on undo and never report a skipped change", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, post, me, url, read, drain, jar } = await linkedProject(server, page);
    expect((await post("handoff", { op: "publish", revision: 0, delegate: me, definition: {
      when: "manual", apply: true, reversible: true, action: { field: "assigneeId", value: null },
      extraActions: [{ type: "set_completion", completed: true }],
    } })).status).toBe(200);
    const start = () => post("handoff", { op: "start", task: a.id });
    expect((await start()).status).toBe(200);
    const [run] = await drain();
    expect(run).toMatchObject({ rule: "handoff", status: "applied" });
    expect((await post("handoff", { op: "undo", run: run!.run })).status).toBe(200);
    const restored = await read(a.id);
    expect(restored).toMatchObject({ assigneeId: me, completedAt: null });
    expect((await start()).status).toBe(200);
    expect((await patchTask(server, jar, a.id, { expectedVersion: restored.version, title: "Newer edit" })).status).toBe(200);
    expect(await drain()).toMatchObject([{ rule: "handoff", status: "skipped" }]);
    await page.goto(url.replace("view=board", "view=automation"));
    await page.getByTestId("automation-history-toggle").click();
    const history = page.getByTestId("automation-history-list");
    const event = (name: string) => history.locator("li").filter({ hasText: "handoff" })
      .filter({ has: page.locator('[title="' + name + '"]') });
    await expect(event("automation.undo")).toContainText("Completed → Incomplete");
    await expect(event("automation.skipped")).toBeVisible();
    await expect(event("automation.skipped")).not.toContainText("→");
    await expect(event("automation.undo")).toContainText("Unassigned → E2E Admin");
    await expect(history.getByText("E2E Admin → Unassigned")).toHaveCount(1);
  } finally { await page.close(); await server.close(); }
});

test("compound completion history uses the final custom field value and reverses additional assignments", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { a, post, me, url, read, drain, root, jar } = await linkedProject(server, page);
    const field = await api<{ field: { id: string } }>(server.baseURL, root + "/custom-fields", {
      method: "POST", jar, json: { name: "Points", fieldType: "number" },
    });
    expect(field.status).toBe(201);
    const fieldId = field.data.field.id;
    expect((await post("score", { op: "publish", revision: 0, delegate: me, definition: {
      when: "manual", apply: true, reversible: true, action: { field: "customField", fieldId, value: 5 },
      extraActions: [
        { type: "set_custom_field", fieldId, value: 10 },
        { type: "set_assignee", assigneeId: null },
        { type: "set_completion", completed: true },
      ],
    } })).status).toBe(200);
    expect((await post("score", { op: "start", task: a.id })).status).toBe(200);
    const [run] = await drain();
    expect(run).toMatchObject({ rule: "score", status: "applied" });
    expect(await read(a.id)).toMatchObject({ assigneeId: null, customFields: { [fieldId]: 10 } });
    expect((await post("score", { op: "undo", run: run!.run })).status).toBe(200);
    const restored = await read(a.id);
    expect(restored).toMatchObject({ assigneeId: me, completedAt: null });
    expect(restored.customFields?.[fieldId]).toBeUndefined();
    await page.goto(url.replace("view=board", "view=automation"));
    await page.getByTestId("automation-history-toggle").click();
    const rows = page.getByTestId("automation-history-list").locator("li").filter({ hasText: "score" });
    const undo = rows.filter({ has: page.locator('[title="automation.undo"]') });
    await expect(undo).toContainText("Unassigned → E2E Admin");
    await expect(undo).toContainText("Points: 10 → ∅");
    await expect(rows.getByText("Points: ∅ → 10")).toHaveCount(1);
  } finally { await page.close(); await server.close(); }
});

test("mixed bulk completion preserves pending work and a newer edit still wins", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { list, row, drain, seed, read, jar, done, active } = await linkedProject(server, page);
    const a = await seed("First");
    const b = await seed("Second");
    const selectBoth = async () => {
      await row(a.id).locator("[data-list-grip]").click();
      await row(b.id).locator("[data-list-grip]").click({ modifiers: ["ControlOrMeta"] });
      await expect(page.locator("[data-bulk-bar]")).toHaveAccessibleName("2 selected");
    };
    await page.goto(list);
    await row(a.id).locator("[data-task-complete-toggle]").click();
    await expect.poll(() => read(a.id)).toMatchObject({ completedAt: expect.any(String) });
    const first = await read(a.id);
    await selectBoth();
    await page.locator("[data-bulk-complete]").click();
    await expect(page.locator("[data-bulk-bar]")).toHaveCount(0);
    expect(await read(a.id)).toMatchObject({ completedAt: first.completedAt, version: first.version });
    const results = await drain();
    expect(results).toHaveLength(4);
    for (const task of [a, b]) {
      expect(results.filter(r => r.task === task.id)).toMatchObject([
        { rule: "closed", status: "applied" }, { rule: "finish", status: "skipped" },
      ]);
      await expect(row(task.id).locator("[data-task-status]")).toHaveText(done.name);
    }
    await selectBoth();
    await page.locator("[data-bulk-more]").click();
    await page.locator("[data-bulk-reopen]").click();
    await expect(page.locator("[data-bulk-bar]")).toHaveCount(0);
    const latest = await read(b.id);
    expect(latest.completedAt).toBeNull();
    expect((await patchTask(server, jar, b.id, { expectedVersion: latest.version, title: "Concurrent edit" })).status).toBe(200);
    const reopened = await drain();
    expect(reopened.filter(r => r.task === b.id)).toMatchObject([{ rule: "reopened", status: "skipped" }]);
    await expect(row(a.id).locator("[data-task-status]")).toHaveText(active.name);
    await expect(row(b.id)).toContainText("Concurrent edit");
    await page.reload();
    for (const task of [a, b]) {
      await expect(row(task.id).locator("[data-task-complete-toggle]")).toHaveAttribute("aria-pressed", "false");
      await expect(row(task.id).locator("[data-task-status]")).toHaveText(task === a ? active.name : done.name);
    }
    await page.goto(list.replace("view=list", "view=automation"));
    await page.getByTestId("automation-history-toggle").click();
    const skipped = page.getByTestId("automation-history-list").locator("li")
      .filter({ has: page.locator('[title="automation.skipped"]') }).filter({ hasText: "reopened" });
    await expect(skipped).toBeVisible();
    await expect(skipped).not.toContainText("→");
  } finally { await page.close(); await server.close(); }
});
