import { readFileSync } from "node:fs";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { ProjectDto, TaskRecurrenceResponse } from "@prood/contracts";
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
let project: ProjectDto;
let adminContext: BrowserContext;
let adminPage: Page;

const cspViolations: string[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

async function trackPage(page: Page): Promise<void> {
  await page.exposeBinding("__proodPr36Csp", (_src, message: string) => {
    cspViolations.push(message);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (
        window as unknown as { __proodPr36Csp?: (m: string) => void }
      ).__proodPr36Csp?.(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
}

async function loginBrowser(
  browser: Browser,
  email: string,
  password: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: server.baseURL,
    acceptDownloads: true,
  });
  const page = await context.newPage();
  await trackPage(page);
  await page.goto("/");
  await page.locator("[data-login-form]").waitFor();
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click('[data-login-form] button[type="submit"]');
  await page.locator('[data-nav-view="list"]').waitFor();
  return { context, page };
}

test.beforeAll(async ({ browser }) => {
  server = await startE2EServer();
  adminJar = await bootstrapAdmin(server);
  const ws = await createWorkspace(
    server,
    adminJar,
    "Stage5A PR36 WS",
    `s5a-36-${Date.now().toString(36)}`,
  );
  workspaceId = ws.id;
  project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Recurrence & CSV Project",
    "workspace",
  );
  await createTask(server, adminJar, project.id, {
    title: "=1+1 Formula Task",
    dueOn: "2026-12-10",
  });

  const a = await loginBrowser(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
  adminContext = a.context;
  adminPage = a.page;
});

test.afterAll(async () => {
  await adminContext?.close();
  await server?.close();
});

test("Recurrence editor spawns next task on complete, CSV export neutralizes formulas, and CSV import supports atomic success & error feedback", async () => {
  const page = adminPage;
  await page.goto(`/?workspace=${workspaceId}&project=${project.id}&view=list`);
  await expect(page.locator(`[data-project-id="${project.id}"]`)).toBeVisible();

  // 1) CSV Export download with formula neutralization
  await page.click('[data-list-tool="options"]');
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("[data-list-csv-export]").click(),
  ]);
  const downloadedPath = await download.path();
  expect(downloadedPath).toBeTruthy();
  const downloadedCsv = readFileSync(downloadedPath!, "utf8");
  expect(downloadedCsv).toContain("'=1+1 Formula Task");
  await expect(page.locator("[data-list-csv-notice]")).toBeVisible();

  // 2) Configure Recurrence in Task Pane and trigger on completion
  await page
    .locator("[data-task-row]", { hasText: "=1+1 Formula Task" })
    .locator('[data-list-open-task]')
    .click();
  await page.locator("[data-task-pane]").waitFor();

  await page.locator("[data-pane-group=fields] > summary").click();
  await page.locator("[data-recurrence-frequency]").selectOption("daily");
  await page.locator("[data-recurrence-interval]").fill("3");
  const savingRule = page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/recurrence"));
  await page.locator("[data-recurrence-save]").click();
  const saved = await savingRule;
  expect(saved.ok()).toBe(true);
  const { recurrence } = await saved.json();
  await expect(page.locator("[data-recurrence-delete]")).toBeEnabled();
  await page.locator("[data-recurrence-interval]").fill("4");
  const remote = await api<TaskRecurrenceResponse>(server.baseURL, new URL(saved.url()).pathname, {
    jar: adminJar, method: "PUT", json: { frequency: "daily", interval: 5, expectedVersion: recurrence.version, expectedRecurrenceId: recurrence.id },
  });
  expect(remote.status).toBe(200);
  if (!remote.data.recurrence) throw new Error("Missing updated rule");
  await expect(page.locator("[data-recurrence-error]")).toContainText("another session");
  await expect(page.locator("[data-recurrence-interval]")).toHaveValue("4");
  await expect(page.locator("[data-recurrence-delete]")).toBeDisabled();
  await expect(page.locator("[data-recurrence-save]")).toBeDisabled();
  await page.locator("[data-recurrence-discard]").click();
  await expect(page.locator("[data-recurrence-interval]")).toHaveValue("5");
  const removingRule = page.waitForResponse(r => r.request().method() === "DELETE" && r.url() === saved.url());
  await page.locator("[data-recurrence-delete]").click();
  const removed = await removingRule;
  expect(removed.request().postDataJSON()).toEqual({
    expectedRecurrenceId: remote.data.recurrence.id, expectedVersion: remote.data.recurrence.version,
  });
  expect((await removed.json()).deleted).toBe(true);
  await expect(page.locator("[data-recurrence-frequency]")).toHaveValue("none");
  await page.locator("[data-recurrence-frequency]").selectOption("daily");
  await page.locator("[data-recurrence-interval]").fill("3");
  await page.locator("[data-recurrence-save]").click();
  await expect(page.locator("[data-recurrence-notice]")).toBeVisible();

  // Completing a clean task immediately saves and spawns its next occurrence.
  await page.locator("[data-task-pane-complete-toggle]").click();
  await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.locator("[data-task-pane] .prood-status-banner"),
  ).toContainText("=1+1 Formula Task");

  // Close pane and verify spawned second occurrence appears in List View
  await page.locator("[data-task-pane-close]").click();
  await expect(
    page.locator("[data-task-row]", { hasText: "=1+1 Formula Task" }),
  ).toHaveCount(2);

  // 3) Invalid CSV Import shows error alert without adding partial rows
  const countBeforeBadImport = await page.locator("[data-task-row]").count();
  await page.locator("[data-list-csv-import-input]").setInputFiles({
    name: "bad.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("title,status\nValid Row,MissingStatusName\n"),
  });
  await expect(page.locator("[data-list-csv-error]")).toBeVisible();
  expect(await page.locator("[data-task-row]").count()).toBe(countBeforeBadImport);

  // 4) Valid CSV Import creates rows and updates list
  const todoStatusName = project.statuses[0]!.name;
  await page.locator("[data-list-csv-import-input]").setInputFiles({
    name: "good.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      `title,status,task_kind,progress\nImported CSV Task,${todoStatusName},task,20\n`,
    ),
  });
  await expect(page.locator("[data-list-csv-notice]")).toBeVisible();
  await expect(
    page.locator("[data-task-row]", { hasText: "Imported CSV Task" }),
  ).toBeVisible();

  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  const unexpectedConsoleErrors = consoleErrors.filter(
    (entry) =>
      !/401 \(Unauthorized\)/.test(entry) &&
      !/400 \(Bad Request\)/.test(entry),
  );
  expect(unexpectedConsoleErrors).toEqual([]);
});
