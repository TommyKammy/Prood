import { expect, test } from "@playwright/test";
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
let workspaceId: string;

test.beforeAll(async () => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, adminJar, "Phase 23 WS", "phase23-ws");
  workspaceId = ws.id;
});

test.afterAll(async () => {
  await server?.close();
});

test("builds, dry-runs, publishes custom-field automation and blocks field deletion (UX-156..167)", async ({
  browser,
}) => {
  const project = await createProject(server, adminJar, workspaceId, "Deals P23");
  const cfRes = await api<{ field: { id: string; name: string; version: number } }>(
    server.baseURL,
    `/api/v1/projects/${project.id}/custom-fields`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Price", fieldType: "number" },
    },
  );
  expect(cfRes.status).toBe(201);
  const priceFieldId = cfRes.data.field.id;

  const task = await createTask(server, adminJar, project.id, {
    title: "Big Enterprise Deal",
    statusId: project.statuses[0]!.id,
  });

  await api(server.baseURL, `/api/v1/tasks/${task.id}/custom-fields`, {
    method: "PUT",
    jar: adminJar,
    json: { expectedTaskVersion: task.version, values: { [priceFieldId]: 1_200_000 } },
  });

  const ctx = await browser.newContext({ baseURL: server.baseURL });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.goto("/");
  await page.locator("[data-login-form]").waitFor();
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click('[data-login-form] button[type="submit"]');
  await page.locator('[data-nav-view="list"]').waitFor();

  // Open project Automation tab
  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=automation`);
  await page.locator('[data-testid="automation-studio"]').waitFor();

  // Build custom_field.changed rule with Price >= 1,000,000 condition
  await page.fill('[data-testid="automation-rule-name"]', "price-auto");
  await page.selectOption('[data-testid="automation-when"]', "custom_field.changed");
  await page.selectOption('[data-testid="automation-trigger-cf-field"]', priceFieldId);
  await page.click('[data-testid="automation-condition-add-root"]');
  await page.selectOption('[data-testid="automation-condition-field-root-0"]', priceFieldId);
  await page.selectOption('[data-testid="automation-condition-op-root-0"]', "gte");
  await page.fill('[data-testid="automation-condition-value-root-0"]', "1000000");

  // Dry-run test
  await page.click('[data-testid="automation-btn-preview"]');
  await page.locator('[data-testid="automation-dry-run-zero-writes"]').waitFor();
  await expect(page.locator('[data-testid="automation-condition-trace"]')).toBeVisible();
  await expect(page.locator('[data-testid="automation-condition-trace"]')).toContainText("✓");

  // Publish rule
  await page.click('[data-testid="automation-btn-publish"]');
  await expect(page.locator('[data-testid="automation-status"]')).toContainText("price-auto");

  // UX-165: Custom field removal preview via API reports automation blocker
  const usageRes = await api<{
    removal?: { blockers: string[]; automationRules?: Array<{ rule: string }> };
  }>(
    server.baseURL,
    `/api/v1/projects/${project.id}/custom-fields?usageFor=${priceFieldId}`,
    { jar: adminJar },
  );
  expect(usageRes.status).toBe(200);
  expect(usageRes.data.removal?.blockers).toContain("automation");
  expect(usageRes.data.removal?.automationRules?.[0]?.rule).toBe("price-auto");

  // Narrow viewport sanity check (375px) + no JS errors
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator('[data-testid="automation-studio"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
  await ctx.close();
});
