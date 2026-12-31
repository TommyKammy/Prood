import { expect, test, type Page } from "@playwright/test";
import type { ProjectOverviewResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
  todayIso,
  toggleSidebarTheme,
} from "./helpers.js";

async function loginPage(tab: Page, baseURL: string, email: string, password: string) {
  await tab.goto(baseURL);
  await tab.fill('input[name="email"]', email);
  await tab.fill('input[name="password"]', password);
  await tab.click("[data-login-form] button[type=submit]");
  await expect(tab.locator("[data-sidebar-toggle]")).toBeVisible();
}

async function openOverviewTab(page: Page) {
  await page.locator('[data-builtin-view-tab="overview"]').click();
  await expect(page.locator('[data-testid="project-overview-view"]')).toBeVisible();
  await expect(page.locator('[data-overview-section="description"]')).toBeVisible();
}

test("overview redraw keeps both columns' drafts and focus within the current project", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Overview drafts", "overview-drafts");
    const first = await createProject(server, jar, ws.id, "First");
    const second = await createProject(server, jar, ws.id, "Second");
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${first.id}&view=overview`);
    const goal = page.locator("[data-overview-goal-title]");
    const link = page.locator("[data-overview-link-title]");
    await goal.fill("Launch goal");
    await link.fill("Project resource");
    const previous = await link.elementHandle();
    await link.evaluate((input: HTMLInputElement) => {
      input.setSelectionRange(2, 6);
      window.dispatchEvent(new Event("prood:overview-refresh"));
    });
    await expect.poll(() => previous.evaluate(node => node.isConnected)).toBe(false);
    await expect(goal).toHaveValue("Launch goal");
    await expect(link).toHaveValue("Project resource");
    await expect(link).toBeFocused();
    expect(await link.evaluate((input: HTMLInputElement) =>
      [input.selectionStart, input.selectionEnd])).toEqual([2, 6]);

    await page.locator(`[data-project-id="${second.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp("project=" + second.id));
    if (new URL(page.url()).searchParams.get("view") !== "overview") await openOverviewTab(page);
    await expect(page.getByTestId("project-overview-view")).toHaveAttribute("data-project-id", second.id);
    await expect(goal).toHaveValue("");
    await expect(link).toHaveValue("");
  } finally {
    await server.close();
  }
});

test("Phase 22 Overview covers UX-144..155 including lazy load, conflicts, isolation, and narrow dark JA layout", async ({
  page,
  browser,
}) => {
  const server = await startE2EServer();
  const viewer = await browser.newPage();
  const overviewChunkRequests: string[] = [];

  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Overview WS", "overview-ws");
    const proj = await createProject(server, jar, ws.id, "Launch Project");
    const privProj = await createProject(server, jar, ws.id, "Private Vault", "private");
    await inviteUser(server, jar, ws.id, VIEWER_EMAIL, "viewer");

    // Tasks: 1 completed, 1 overdue milestone, 1 overdue + blocked task, 1 secret blocker
    const doneTask = await createTask(server, jar, proj.id, {
      title: "Initial Discovery",
      dueOn: todayIso(-5),
    });
    const doneRes = await api(server.baseURL, `/api/v1/tasks/${doneTask.id}`, {
      method: "PATCH",
      jar,
      json: {
        completedAt: new Date().toISOString(),
        expectedVersion: doneTask.version,
      },
    });
    expect(doneRes.status).toBe(200);
    const milestone = await createTask(server, jar, proj.id, {
      title: "Beta Milestone",
      taskKind: "milestone",
      dueOn: todayIso(3),
    });
    const secretBlocker = await createTask(server, jar, privProj.id, {
      title: "CONFIDENTIAL BLOCKER",
      dueOn: todayIso(1),
    });
    const blockedOverdue = await createTask(server, jar, proj.id, {
      title: "Ship Public API",
      dueOn: todayIso(-2),
    });
    await api(server.baseURL, `/api/v1/tasks/${blockedOverdue.id}/dependencies`, {
      method: "POST",
      jar,
      json: { expectedVersion: blockedOverdue.version, targetTaskId: secretBlocker.id, type: "blocked_by" },
    });

    // Private note linked as resource -> viewer must NOT see it
    const secretNoteRes = await api<{ note: { id: string } }>(
      server.baseURL,
      `/api/v1/workspaces/${ws.id}/notes`,
      {
        method: "POST",
        jar,
        json: {
          projectId: privProj.id,
          title: "SECRET SPEC NOTE",
        },
      },
    );
    expect(secretNoteRes.status).toBe(201);
    const secretNoteId = secretNoteRes.data.note.id;

    // Portfolio containing project
    const ptfRes = await api<{ portfolio: { id: string } }>(
      server.baseURL,
      `/api/v1/workspaces/${ws.id}/portfolios`,
      {
        method: "POST",
        jar,
        json: { name: "Strategic Portfolio", color: "indigo", projectIds: [proj.id] },
      },
    );
    expect(ptfRes.status).toBe(201);

    // Track chunk fetches on List view first (UX-155 lazy loading)
    page.on("request", (req) => {
      if (req.url().includes("project-overview-view")) {
        overviewChunkRequests.push(req.url());
      }
    });

    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${proj.id}&view=list`);
    await expect(page.locator('[data-builtin-view-tab="overview"]')).toBeVisible();
    expect(overviewChunkRequests).toHaveLength(0);

    // Now click Overview tab -> lazy chunk loads!
    await openOverviewTab(page);
    expect(overviewChunkRequests.length).toBeGreaterThan(0);

    // UX-145: Inline description edit + reload + 409 conflict draft preservation
    await page.click("[data-overview-desc-edit]");
    await page.fill("[data-overview-desc-input]", "First overview description");
    await page.click("[data-overview-desc-save]");
    await expect(page.locator("[data-overview-desc-text]")).toHaveText(
      "First overview description",
    );
    await page.reload();
    await expect(page.locator("[data-overview-desc-text]")).toHaveText(
      "First overview description",
    );

    // Simulate concurrent edit on server while user is editing
    await page.click("[data-overview-desc-edit]");
    await page.fill("[data-overview-desc-input]", "Unsaved draft preserved");
    const latestOv = await api<ProjectOverviewResponse>(
      server.baseURL,
      `/api/v1/projects/${proj.id}/overview`,
      { jar, method: "GET" },
    );
    await api(server.baseURL, `/api/v1/projects/${proj.id}`, {
      method: "PATCH",
      jar,
      json: {
        expectedVersion: latestOv.data.overview.projectVersion,
        description: "Concurrent server update",
      },
    });
    await page.click("[data-overview-desc-save]");
    await expect(page.locator("[data-overview-desc-conflict]")).toBeVisible();
    await expect(page.locator("[data-overview-desc-input]")).toHaveValue(
      "Unsaved draft preserved",
    );
    await page.click("[data-overview-desc-discard]");
    await expect(page.locator("[data-overview-desc-text]")).toHaveText(
      "Concurrent server update",
    );

    // UX-146: Goals & success criteria
    await page.fill("[data-overview-goal-title]", "Launch GA");
    await page.click("[data-overview-goal-add]");
    await expect(page.locator("[data-overview-goals-list]")).toContainText("Launch GA");
    await page.fill("[data-overview-criterion-text]", "Zero P1 bugs");
    await page.click("[data-overview-criterion-add]");
    await expect(page.locator("[data-overview-criteria-list]")).toContainText("Zero P1 bugs");

    // UX-148: Explicit dates separate from inferred task dates
    await page.fill("[data-overview-start-date]", todayIso(-10));
    await page.fill("[data-overview-due-date]", todayIso(30));
    await page.click("[data-overview-save-dates]");
    await expect(page.locator("[data-overview-inferred-dates]")).toContainText(todayIso(-5));

    // UX-151: Publish status update from Overview composer (reusing /planning)
    await page.click("[data-overview-new-update]");
    await page.selectOption("[data-overview-update-health]", "at_risk");
    await page.fill("[data-overview-update-progress]", "API work in progress");
    await page.fill("[data-overview-update-concerns]", "External dependency delay");
    await page.click("[data-overview-update-publish]");
    await expect(page.locator("[data-overview-updates-list]")).toContainText(
      "API work in progress",
    );
    await expect(page.locator("[data-overview-report-health]")).toContainText(/At risk|注意/);
    await expect(page.locator("[data-overview-project-status-select]")).toHaveValue("");

    // UX-152: Add external link & link private note via API
    await page.fill("[data-overview-link-title]", "Runbook");
    await page.fill("[data-overview-link-url]", "https://example.com/runbook");
    await page.click("[data-overview-link-add]");
    const extLink = page.locator('[data-overview-resources-list] a', { hasText: "Runbook" });
    await expect(extLink).toHaveAttribute("rel", "noopener noreferrer");

    const ovBefore = await api<ProjectOverviewResponse>(
      server.baseURL,
      `/api/v1/projects/${proj.id}/overview`,
      { jar, method: "GET" },
    );
    await api(server.baseURL, `/api/v1/projects/${proj.id}/overview`, {
      method: "PUT",
      jar,
      json: {
        expectedRevision: ovBefore.data.overview.revision,
        startDate: ovBefore.data.overview.dates.explicitStartDate,
        dueDate: ovBefore.data.overview.dates.explicitDueDate,
        goals: ovBefore.data.overview.goals,
        successCriteria: ovBefore.data.overview.successCriteria,
        resources: [
          ...ovBefore.data.overview.resources.map((r) => ({
            id: r.id,
            kind: r.kind,
            title: r.title,
            ...(r.url ? { url: r.url } : {}),
            ...(r.noteId ? { noteId: r.noteId } : {}),
            description: r.description,
          })),
          { id: "r_sec", kind: "note", title: "Secret Spec", noteId: secretNoteId, description: "" },
        ],
      },
    });
    await page.reload();
    await expect(page.locator("[data-overview-resources-list]")).toContainText("Secret Spec");

    // UX-154: Deduplicated risk row has both blocked + overdue reasons
    const riskRow = page.locator(`[data-overview-risk-key="task:${blockedOverdue.id}"]`);
    await expect(riskRow).toHaveCount(1);
    await expect(riskRow.locator('[data-overview-risk-reason="blocked"]')).toBeVisible();
    await expect(riskRow.locator('[data-overview-risk-reason="overdue"]')).toBeVisible();

    // UX-147: Open Share dialog from Overview
    await page.click("[data-overview-manage-members]");
    await expect(page.locator("[data-project-share-dialog]")).toBeVisible();
    await page.keyboard.press("Escape");

    // UX-150: Open milestone task pane and stay on Overview when closing
    await page.click(`[data-overview-milestone-open="${milestone.id}"]`);
    await expect(page.locator('[data-task-pane]')).toBeVisible();
    await expect(page.locator('[data-testid="project-overview-view"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-task-pane]')).toBeHidden();
    await expect(page.locator('[data-testid="project-overview-view"]')).toBeVisible();

    // UX-149: Drilldown overdue metric -> List view filtered to overdue
    await page.click('[data-overview-metric="overdue"]');
    await expect(page.locator('[data-builtin-view-tab="list"]')).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.locator(`[data-task-row="${blockedOverdue.id}"]`)).toBeVisible();
    await expect(page.locator(`[data-task-row="${doneTask.id}"]`)).toHaveCount(0);

    // UX-144: Set Overview as default tab, reload, then hide & restore via overflow menu
    await page.click("[data-tab-options=overview]");
    await page.click("[data-default-view-tab=overview]");
    await expect(page.locator("[data-tab-revision]")).not.toHaveAttribute("aria-busy", "true");
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${proj.id}`);
    await expect(page.locator('[data-builtin-view-tab="overview"]')).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.click("[data-tab-options=overview]");
    await page.click("[data-tab-hide=overview]");
    await expect(page.locator("[data-tab-revision]")).not.toHaveAttribute("aria-busy", "true");
    await page.click("[data-builtin-view-tab=list]");
    await expect(page.locator('[data-builtin-view-tab="overview"]')).toHaveCount(0);
    await page.click("[data-views-more]");
    await page.click("[data-tab-toggle=overview]");
    await expect(page.locator("[data-tab-revision]")).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator('[data-builtin-view-tab="overview"]')).toBeVisible();

    // UX-153: Return to Overview and open linked portfolio
    await openOverviewTab(page);
    await page.click(`[data-overview-portfolio-open="${ptfRes.data.portfolio.id}"]`);
    await expect(page.locator('[data-testid="portfolios-view"]')).toBeVisible();

    // UX-155: Viewer read-only + zero leakage of private note/blocker
    await loginPage(viewer, server.baseURL, VIEWER_EMAIL, USER_PASSWORD);
    await viewer.goto(`${server.baseURL}/?workspace=${ws.id}&project=${proj.id}&view=overview`);
    await expect(viewer.locator("[data-overview-readonly]")).toBeVisible();
    await expect(viewer.locator("[data-overview-desc-edit]")).toHaveCount(0);
    await expect(viewer.locator("[data-overview-new-update]")).toHaveCount(0);
    await expect(viewer.locator("[data-overview-resources-list]")).not.toContainText("Secret Spec");
    await expect(viewer.locator("[data-overview-risks-list]")).not.toContainText(
      "CONFIDENTIAL BLOCKER",
    );

    // Dark mode + Japanese locale + 375px narrow layout
    await toggleSidebarTheme(viewer);
    await expect(viewer.locator("html")).toHaveAttribute("data-theme", "dark");
    await viewer.click("[data-nav-view=settings]");
    await viewer.click('[data-settings-category="profile"]');
    // A document navigation can abort the asynchronous preference write.
    const [localeSaved] = await Promise.all([
      viewer.waitForResponse(response =>
        new URL(response.url()).pathname === "/api/v1/me/preferences" &&
        response.request().method() === "PATCH" &&
        response.request().postDataJSON()?.locale === "ja"),
      viewer.click("[data-locale-toggle]"),
    ]);
    expect(localeSaved.status()).toBe(200);
    await viewer.goto(`${server.baseURL}/?workspace=${ws.id}&project=${proj.id}&view=overview`);
    await expect(viewer.locator('[data-overview-section="description"]')).toContainText(
      "プロジェクト説明",
    );
    await viewer.setViewportSize({ width: 375, height: 812 });
    await expect(viewer.locator('[data-testid="project-overview-view"]')).toBeVisible();
    const scrollWidth = await viewer.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(scrollWidth).toBeLessThanOrEqual(375);
  } finally {
    await viewer.close();
    await server.close();
  }
});
