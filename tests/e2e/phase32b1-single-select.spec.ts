import { expect, test, type Page } from "@playwright/test";
import type { CustomFieldDefinitionResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createProject, createTask,
  createWorkspace, getTask, startE2EServer, type E2EServer,
} from "./helpers.js";

async function setup(page: Page, server: E2EServer) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "choices");
  const project = await createProject(server, jar, ws.id, "Release");
  const todo = project.statuses.find(s => s.category === "todo")!;
  const done = project.statuses.find(s => s.category === "done")!;
  const path = `/api/v1/projects/${project.id}/custom-fields`;
  // Neither the field name nor an option label identifies a built-in status.
  const created = await api<CustomFieldDefinitionResponse>(server.baseURL, path, {
    method: "POST", jar, json: { name: "Status", fieldType: "single_select",
      options: [{ label: done.name, color: "amber" }, { label: "審査中", color: "purple" }] },
  });
  expect(created.status).toBe(201);
  const { field } = created.data;
  const first = field.options[0]!;
  const second = field.options[1]!;
  const task = await createTask(server, jar, project.id, {
    title: "Review", statusId: todo.id, customFields: { [field.id]: first.id },
  });
  const login = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
    headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.ok()).toBe(true);
  const url = `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`;
  const read = async () => (await getTask(server, jar, task.id)).task;
  return { jar, task, field, first, second, todo, done, path, url, read };
}

test("status and a same-named field share list controls but keep independent values and visibility", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { task, field, first, second, done, url, read } = await setup(page, server);
    await page.goto(url);
    await page.click("[data-cf-columns]");
    await page.click(`[data-cf-show-now="${field.id}"]`);
    await expect(page.locator('[data-column-button="status"]')).toHaveAttribute("title", "Task status");
    await expect(page.locator(`[data-column-button="${field.id}"]`)).toHaveAttribute("title", "Status");
    const row = page.locator(`[data-task-row="${task.id}"]`);
    const status = row.locator("[data-task-status]");
    const custom = row.locator(`[data-cf-cell="${field.id}"]`);
    await expect(status.locator(".prood-cf-tag")).toHaveAttribute("data-cf-color", "slate");
    await expect(custom.locator(".prood-cf-tag")).toHaveAttribute("data-cf-color", "amber");
    await status.locator("button").click();
    await status.locator("select.prood-single-select").selectOption(done.id);
    await expect.poll(read).toMatchObject({ completedAt: null, statusId: done.id, customFields: { [field.id]: first.id } });
    await expect(status.locator(".prood-cf-tag")).toHaveAttribute("data-cf-color", "green");
    await custom.locator("[data-cf-value]").press("Enter");
    await custom.locator("select.prood-single-select").selectOption(second.id);
    await expect.poll(read).toMatchObject({ completedAt: null, statusId: done.id, customFields: { [field.id]: second.id } });
    await page.reload();
    await expect(custom.locator(".prood-cf-tag")).toHaveAttribute("data-cf-color", "purple");
    await status.locator("button").click();
    await status.locator("select").selectOption("none");
    await expect.poll(read).toMatchObject({ statusId: null, customFields: { [field.id]: second.id } });
    await expect(status).toHaveText("—");
    await page.click("[data-list-columns-toggle]");
    await page.locator('[data-list-column-toggle="status"]').uncheck();
    await expect(status).toHaveCount(0);
    await expect(custom).toContainText(second.label);
    await expect(row.locator("[data-task-complete-toggle]")).toHaveCount(1);
  } finally { await server.close(); }
});

test("mobile pane searches either field, protects IME input and retains retired values until an explicit edit", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { task, field, first, second, todo, done, url, path, jar, read } = await setup(page, server);
    const retired = await api(server.baseURL, path + "/" + field.id, {
      method: "PATCH", jar, json: { expectedVersion: field.version,
        options: field.options.map(({ id, label, color }) => ({ id, label, color, archived: id === first.id })) },
    });
    expect(retired.status).toBe(200);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + "&task=" + task.id);
    const pane = page.locator("[data-task-pane]");
    const status = pane.locator("[data-task-pane-status]");
    const search = pane.locator("[data-quick-search]");
    const custom = pane.locator(`[data-task-cf-input="${field.id}"]`);
    await expect(status).toHaveValue(todo.id);
    await status.click();
    await expect(pane.getByRole("listbox").getByRole("option", { selected: true })).toHaveText(todo.name);
    await search.fill(done.name);
    await search.press("Enter");
    await expect.poll(read).toMatchObject({ completedAt: null, statusId: done.id, customFields: { [field.id]: first.id } });
    await expect(pane.locator("[data-task-pane-complete-toggle]")).toHaveAttribute("aria-pressed", "false");
    await pane.locator("[data-pane-group=fields] > summary").click();
    await expect(custom).toHaveValue(first.id);
    await expect(custom.locator("option:checked")).toBeDisabled();
    await expect(custom.locator("option:checked")).toContainText("Retired");
    await custom.press("Enter");
    await expect(pane.locator(`[data-quick-choice="${first.id}"]`)).toHaveCount(0);
    // An archived selection has no match in the picker. A second Enter
    // must not choose "Unset" without a query or keyboard navigation.
    await search.press("Enter");
    await expect(custom).toHaveValue(first.id);
    await expect(search).toBeFocused();
    await search.press("ArrowDown");
    await expect(pane.locator('[data-quick-choice=""]')).toHaveClass(/is-active/);
    await search.press("Escape");
    await expect(custom).toBeFocused();
    await custom.click();
    await search.fill("審査");
    await search.dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect(custom).toBeFocused();
    await expect(custom).toHaveValue(first.id);
    await custom.click();
    await search.fill("審査");
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(search).toBeVisible();
    await expect(custom).toHaveValue(first.id);
    await search.press("Enter");
    await expect(custom).toHaveValue(second.id);
    await pane.locator("[data-task-cf-save]").click();
    await expect.poll(read).toMatchObject({ statusId: done.id, completedAt: null, customFields: { [field.id]: second.id } });
    await page.reload();
    await expect(status).toHaveValue(done.id);
    await expect(custom).toHaveValue(second.id);
    await expect(custom.locator(`option[value="${first.id}"]`)).toHaveCount(0);
  } finally { await server.close(); }
});

test("a transient field refresh failure keeps the selected draft until retry", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { task, field, first, second, path, jar, url, read } = await setup(page, server);
    await page.goto(url + "&task=" + task.id);
    const pane = page.locator("[data-task-pane]");
    await pane.locator("[data-pane-group=fields] > summary").click();
    const custom = pane.locator(`[data-task-cf-input="${field.id}"]`);
    await custom.click();
    await pane.locator(`[data-quick-choice="${second.id}"]`).click();
    await expect(custom).toHaveValue(second.id);
    await page.route("**" + path + "*", route =>
      route.fulfill({ status: 503, json: { messageKey: "error.generic" } }));
    // Updating the project's definitions in another session triggers a refresh via SSE.
    const created = await api(server.baseURL, path, {
      method: "POST", jar, json: { name: "Estimate", fieldType: "number" },
    });
    expect(created.status).toBe(201);
    const retry = pane.locator("[data-task-cf-retry]");
    await expect(retry).toBeVisible();
    await expect(custom).toBeDisabled();
    await expect(pane.locator("[data-task-cf-save]")).toHaveCount(0);
    await expect(custom).toHaveValue(second.id);
    await expect.poll(read).toMatchObject({ customFields: { [field.id]: first.id } });
    await page.unrouteAll();
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(custom).toHaveValue(second.id);
    await pane.locator("[data-task-cf-save]").click();
    await expect.poll(read).toMatchObject({ customFields: { [field.id]: second.id } });
  } finally { await server.close(); }
});
