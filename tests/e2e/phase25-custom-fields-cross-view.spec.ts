import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import type { ProjectDto, WorkspaceCustomFieldResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

let server: E2EServer;
let adminJar: CookieJar;
let workspaceId = "";
let projectA: ProjectDto;
let projectB: ProjectDto;
let budgetFieldAId = "";
let context: BrowserContext;
let page: Page;
const pageErrors: string[] = [];

async function login(browser: Browser): Promise<void> {
  context = await browser.newContext({ baseURL: server.baseURL });
  page = await context.newPage();
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.goto("/");
  await page.locator("[data-login-form]").waitFor();
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click('[data-login-form] button[type="submit"]');
  await page.locator('[data-nav-view="list"]').waitFor();
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(
    server,
    adminJar,
    "Phase 25 WS",
    `p25-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  projectA = await createProject(server, adminJar, workspaceId, "Alpha P25", "workspace");
  projectB = await createProject(server, adminJar, workspaceId, "Beta P25", "workspace");

  // Create workspace library fields via API (and also verify Settings UI below)
  const libBudget = await api<WorkspaceCustomFieldResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/custom-fields`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Budget", fieldType: "number", unit: "USD" },
    },
  );
  const libPrio = await api<WorkspaceCustomFieldResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/custom-fields`,
    {
      method: "POST",
      jar: adminJar,
      json: {
        name: "Priority",
        fieldType: "single_select",
        options: [
          { label: "High", color: "red" },
          { label: "Low", color: "blue" },
        ],
      },
    },
  );
  const libDate = await api<WorkspaceCustomFieldResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/custom-fields`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Target Date", fieldType: "date" },
    },
  );
  const budgetId = libBudget.data.field.id;
  const prioId = libPrio.data.field.id;
  const dateId = libDate.data.field.id;
  const optHigh = libPrio.data.field.options.find((o) => o.label === "High")!.id;
  const optLow = libPrio.data.field.options.find((o) => o.label === "Low")!.id;

  const cfA1 = await api<{ field: { id: string } }>(
    server.baseURL,
    `/api/v1/projects/${projectA.id}/custom-fields`,
    { method: "POST", jar: adminJar, json: { libraryFieldId: budgetId } },
  );
  budgetFieldAId = cfA1.data.field.id;
  const cfA2 = await api<{ field: { id: string } }>(
    server.baseURL,
    `/api/v1/projects/${projectA.id}/custom-fields`,
    { method: "POST", jar: adminJar, json: { libraryFieldId: prioId } },
  );
  const cfA3 = await api<{ field: { id: string } }>(
    server.baseURL,
    `/api/v1/projects/${projectA.id}/custom-fields`,
    { method: "POST", jar: adminJar, json: { libraryFieldId: dateId } },
  );
  const cfB1 = await api<{ field: { id: string } }>(
    server.baseURL,
    `/api/v1/projects/${projectB.id}/custom-fields`,
    { method: "POST", jar: adminJar, json: { libraryFieldId: budgetId } },
  );

  const t1 = await createTask(server, adminJar, projectA.id, {
    title: "P25 Task One",
    startOn: "2026-12-10",
    dueOn: "2026-12-20",
  });
  const t2 = await createTask(server, adminJar, projectA.id, {
    title: "P25 Task Zero",
    startOn: "2026-12-11",
    dueOn: "2026-12-21",
  });
  const t3 = await createTask(server, adminJar, projectB.id, {
    title: "P25 Beta Task",
  });

  await api(server.baseURL, `/api/v1/tasks/${t1.id}/custom-fields`, {
    method: "PUT",
    jar: adminJar,
    json: { expectedTaskVersion: t1.version,
      values: {
        [cfA1.data.field.id]: 120,
        [cfA2.data.field.id]: optHigh,
        [cfA3.data.field.id]: "2026-12-25",
      },
    },
  });
  await api(server.baseURL, `/api/v1/tasks/${t2.id}/custom-fields`, {
    method: "PUT",
    jar: adminJar,
    json: { expectedTaskVersion: t2.version,
      values: {
        [cfA1.data.field.id]: 0,
        [cfA2.data.field.id]: optLow,
      },
    },
  });
  await api(server.baseURL, `/api/v1/tasks/${t3.id}/custom-fields`, {
    method: "PUT",
    jar: adminJar,
    json: { expectedTaskVersion: t3.version,
      values: { [cfB1.data.field.id]: 80 },
    },
  });

  await api(server.baseURL, `/api/v1/workspaces/${workspaceId}/portfolios`, {
    method: "POST",
    jar: adminJar,
    json: {
      name: "P25 Portfolio",
      projectIds: [projectA.id, projectB.id],
    },
  });

  await login(browser);
});

test.afterAll(async () => {
  await context?.close();
  await server?.close();
  expect(pageErrors).toEqual([]);
});

test("UX-188: Settings shows Workspace Field Library, scope badges, and impact preview", async () => {
  await page.goto(`/?workspace=${workspaceId}&project=${projectA.id}&view=settings`);
  await page.locator('[data-settings-category="fields"]').click();
  await expect(page.getByTestId("workspace-cf-library")).toBeVisible();
  await expect(page.getByTestId("project-cf-scope-badge").first()).toBeVisible();
  await page.getByTestId("workspace-cf-impact-btn").first().click();
  await expect(page.getByTestId("workspace-cf-impact").first()).toBeVisible();
});

test("UX-185: List view shows numeric custom column footer aggregation", async () => {
  await page.locator('[data-nav-view="list"]').click();
  await page.click("[data-cf-columns]");
  await page.click(`[data-cf-show-now="${budgetFieldAId}"]`);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("list-cf-footer")).toBeVisible();
  await expect(page.getByTestId("list-cf-footer")).toContainText("120 USD");
  await page.getByTestId("list-cf-footer-mode").selectOption("avg");
  await expect(page.getByTestId("list-cf-footer")).toContainText("60 USD");
});

test("UX-179 & UX-180: Board card fields toggle and custom field grouping", async () => {
  await page.locator('[data-nav-view="board"]').click();
  await page.getByTestId("board-card-fields-btn").click();
  await expect(page.getByTestId("board-card-fields-panel")).toBeVisible();
  await page.getByTestId("board-card-fields-panel").locator('input[type="checkbox"]').first().check();
  await expect(page.getByTestId("board-card-cf-list").first()).toBeVisible();

  const group = page.locator("[data-board-group-by]");
  const field = await group.locator('optgroup option[value^="cf:"]').first().getAttribute("value");
  expect(field).toBeTruthy();
  await group.selectOption(field!);
  await expect(group).toHaveValue(field!);
  await expect(page.locator('[data-board-column^="cf:"]').first()).toBeVisible();
});

test("UX-181 & UX-182: Timeline color-coding legend and Calendar custom date field selector", async () => {
  await page.locator('[data-nav-view="timeline"]').click();
  await page.locator('[data-timeline-tool="options"]').click();
  const colorSelect = page.getByTestId("timeline-color-select");
  await expect(colorSelect).toBeVisible();
  const cfOptVal = await colorSelect.locator('option[value^="cf:"]').first().getAttribute("value");
  expect(cfOptVal).toBeTruthy();
  await colorSelect.selectOption(cfOptVal!);
  await expect(page.getByTestId("timeline-color-legend")).toBeVisible();

  await page.locator('[data-nav-view="calendar"]').click();
  const dfSelect = page.getByTestId("calendar-date-field-select");
  await expect(dfSelect).toBeVisible();
  const customDateVal = await dfSelect.locator('option:not([value="dueOn"])').first().getAttribute("value");
  await dfSelect.selectOption(customDateVal!);
  await expect(page.getByTestId("calendar-date-field-indicator")).toBeVisible();
});

test("UX-183: Dashboard displays numeric and categorical custom field analytics", async () => {
  await page.locator('[data-nav-view="dashboard"]').click();
  await expect(page.getByTestId("dashboard-cf-analytics")).toBeVisible();
  await expect(page.getByTestId("dashboard-cf-analytics")).toContainText("120 USD");
  await page.locator("[data-dashboard-cf-drill]").first().click();
  await expect(page.locator('[data-nav-view="list"][aria-current="page"]')).toBeVisible();
});

test("UX-184: Portfolio displays cross-project custom field rollup table", async () => {
  await page.locator('[data-nav-view="portfolios"]').click();
  await expect(page.getByTestId("portfolio-cf-rollup")).toBeVisible();
  await expect(page.getByTestId("portfolio-cf-rollup")).toContainText("200 USD");
});

test("UX-186 & 375px viewport: Search dialog custom field filter builder works cleanly", async () => {
  await page.keyboard.press("Control+k");
  await expect(page.locator("[data-search-input]")).toBeVisible();
  await page.locator(".prood-search-details summary").click();
  await expect(page.getByTestId("search-cf-builder")).toBeVisible();
  await page.getByTestId("search-cf-add").click();
  await expect(page.getByTestId("search-cf-row")).toBeVisible();
  await page.locator("[data-search-close]").click();

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/?workspace=${workspaceId}&project=${projectA.id}&view=list`);
  await page.locator("[data-task-row]").first().waitFor();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(4);
});
