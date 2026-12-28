import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import type {
  CreateWorkspaceResponse,
  InboxItemResponse,
  NoteResponse,
  ProjectResponse,
  TaskApprovalResponse,
  TaskCommentResponse,
  TaskResponse,
} from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  inviteUser,
  patchTask,
  startE2EServer,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

interface PageHealth {
  cspViolations: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

async function attachHealthListeners(page: Page): Promise<PageHealth> {
  const health: PageHealth = {
    cspViolations: [],
    consoleErrors: [],
    pageErrors: [],
  };
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as Record<string, unknown>).__proodWorkbenchCspViolations =
      violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(
        `${event.violatedDirective} :: ${event.blockedURI || event.sourceFile || "inline"}`,
      );
    });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") health.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => health.pageErrors.push(String(err)));
  return health;
}

async function assertCleanHealth(page: Page, health: PageHealth): Promise<void> {
  const csp = await page.evaluate(() => {
    return (
      ((window as unknown as Record<string, unknown>)
        .__proodWorkbenchCspViolations as string[] | undefined) ?? []
    );
  });
  expect(csp, "Expected zero CSP violations").toEqual([]);
  expect(health.consoleErrors, "Expected zero console errors").toEqual([]);
  expect(health.pageErrors, "Expected zero page errors").toEqual([]);
}

async function signIn(
  page: Page,
  baseURL: string,
  email: string,
  password: string,
  health: PageHealth,
): Promise<void> {
  await page.goto(baseURL);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await expect(page.locator("[data-nav-view='list']")).toBeVisible();
  // A 401 from the pre-auth `/api/v1/me` probe is expected; discard it.
  health.consoleErrors.length = 0;
}

async function selectWorkspaceAndProject(
  page: Page,
  workspaceId: string,
  projectId: string,
): Promise<void> {
  await page.locator("select").first().selectOption(workspaceId);
  await page.locator(`[data-project-id="${projectId}"]`).click();
  await expect(page.locator("[data-list-toolbar]")).toBeVisible();
}

function lazyWorkbenchAssetUrls(): string[] {
  const metafile = JSON.parse(
    readFileSync("apps/web/dist/metafile.json", "utf8"),
  ) as {
    outputs: Record<string, { inputs?: Record<string, unknown> }>;
  };
  const urls: string[] = [];
  for (const [key, output] of Object.entries(metafile.outputs)) {
    const inputs = Object.keys(output.inputs ?? {});
    if (inputs.some((input) => /workbench/.test(input))) {
      urls.push(`/${key.replace(/^dist\//, "")}`);
    }
  }
  return urls;
}

async function openTaskFromList(page: Page, taskId: string): Promise<void> {
  const row = page.locator(`[data-task-row="${taskId}"]`);
  await row.waitFor();
  await row.locator("[data-list-open-task]").click();
  await expect(page.locator("aside[data-task-pane]")).toBeVisible();
}

test("Collaboration workbench: lazy load, comment IME/SSE inbox, revocation, approval badges, activity, viewer read-only and trash", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  server = await startE2EServer();
  const adminJar = await bootstrapAdmin(server);

  const workspaceRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Collab E2E WS", timezone: "Pacific/Honolulu" },
    },
  );
  expect(workspaceRes.status).toBe(201);
  const workspaceId = workspaceRes.data.workspace.id;

  const collabProjectRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: {
        name: "Collaboration Project",
        visibility: "workspace",
        kind: "general",
      },
    },
  );
  expect(collabProjectRes.status).toBe(201);
  const collabProject = collabProjectRes.data.project;
  const vaultProject = await createProject(
    server,
    adminJar,
    workspaceId,
    "Secret Vault",
    "private",
  );

  const mainTask = await createTask(server, adminJar, collabProject.id, {
    title: "Collaboration Main Task",
  });
  const revokeTask = await createTask(server, adminJar, collabProject.id, {
    title: "Access Revocation Task",
  });
  const trashTask = await createTask(server, adminJar, collabProject.id, {
    title: "Trash Restore Task",
  });

  const noteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: { title: "Trash Purge Note", projectId: collabProject.id },
    },
  );
  expect(noteRes.status).toBe(201);
  const trashNote = noteRes.data.note;

  const memberJar: CookieJar = await inviteUser(
    server,
    adminJar,
    workspaceId,
    MEMBER_EMAIL,
    "member",
  );
  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");

  const waitForInboxItem = async (taskId: string): Promise<string> => {
    await expect
      .poll(
        async () => {
          const items = await memberPage.locator("[data-inbox-item]").evaluateAll(
            (nodes) => nodes.map((node) => node.getAttribute("data-inbox-item")),
          );
          if (items.length === 0) return false;
          const res = await api<{ items: Array<{ id: string; taskId: string }> }>(
            server!.baseURL,
            `/api/v1/workspaces/${workspaceId}/inbox`,
            { jar: memberJar },
          );
          return res.data.items.some((entry) => entry.taskId === taskId);
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    const list = await api<{ items: Array<{ id: string; taskId: string }> }>(
      server!.baseURL,
      `/api/v1/workspaces/${workspaceId}/inbox`,
      { jar: memberJar },
    );
    return list.data.items.find((entry) => entry.taskId === taskId)!.id;
  };

  const adminCtx = await browser.newContext();
  const memberCtx = await browser.newContext();
  const viewerCtx = await browser.newContext();
  const adminPage = await adminCtx.newPage();
  const memberPage = await memberCtx.newPage();
  const viewerPage = await viewerCtx.newPage();

  const healthAdmin = await attachHealthListeners(adminPage);
  const healthMember = await attachHealthListeners(memberPage);
  const healthViewer = await attachHealthListeners(viewerPage);

  try {
    const loadedScripts: string[] = [];
    adminPage.on("response", (response) => {
      if (response.url().endsWith(".js")) loadedScripts.push(response.url());
    });
    let commentPosts = 0;
    adminPage.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().includes("/comments")
      ) {
        commentPosts += 1;
      }
    });

    await signIn(adminPage, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, healthAdmin);
    await selectWorkspaceAndProject(
      adminPage,
      workspaceId,
      collabProject.id,
    );

    // Lazy-loading: the workbench chunks must not be fetched on the List view.
    const workbenchAssets = lazyWorkbenchAssetUrls();
    expect(workbenchAssets.length).toBeGreaterThan(0);
    expect(
      loadedScripts.filter((url) =>
        workbenchAssets.some((asset) => url.endsWith(asset)),
      ),
    ).toEqual([]);
    await expect(adminPage.locator("[data-workbench-view]")).toHaveCount(0);

    // Home & My tasks render without portfolio/investment/budget surfaces.
    await adminPage.locator("[data-nav-view='home']").click();
    await expect(adminPage.locator("[data-workbench-view='home']")).toBeVisible();
    const home = adminPage.locator("[data-workbench-view='home']");
    await expect(home.locator("[data-home-create-task]")).toBeVisible();
    await expect(home.locator("[data-workbench-kpi]")).toHaveCount(4);
    await expect(home.locator("[data-home-tasks]")).toHaveCount(0);
    await expect(home.locator(".prood-home-empty-card.is-empty")).toHaveCount(1);
    await expect(home.locator("[data-workbench-project]")).toHaveCount(2);
    const favoriteToggle = adminPage.locator(`[data-project-favorite-toggle="${collabProject.id}"]`);
    await favoriteToggle.click();
    await expect(home.locator("[data-workbench-project]")).toHaveCount(1);
    await expect(home.locator("[data-workbench-project]")).toContainText("Collaboration Project");
    await favoriteToggle.click();
    await expect(home.locator("[data-workbench-project]")).toHaveCount(2);
    const homeText = await home.innerText();
    expect(homeText).not.toMatch(/portfolio|investment|budget/i);
    await expect(
      adminPage.locator(
        "[data-portfolio], [data-budget], [data-investment], [data-portfolio-approval]",
      ),
    ).toHaveCount(0);

    await adminPage.locator("[data-nav-view='my-tasks']").click();
    await expect(
      adminPage.locator("[data-workbench-view='my-tasks']"),
    ).toBeVisible();
    await expect(
      adminPage.locator("[data-workbench-view='my-tasks']"),
    ).toHaveAttribute("data-workbench-timezone", "Pacific/Honolulu");
    const myTasksText = await adminPage
      .locator("[data-workbench-view='my-tasks']")
      .innerText();
    expect(myTasksText).not.toMatch(/portfolio|investment|budget/i);

    await adminPage.locator("[data-nav-view='list']").click();
    await expect(adminPage.locator("[data-list-toolbar]")).toBeVisible();

    // Member opens Inbox before the mention is created so SSE drives the update.
    await signIn(memberPage, server.baseURL, MEMBER_EMAIL, USER_PASSWORD, healthMember);
    await selectWorkspaceAndProject(
      memberPage,
      workspaceId,
      collabProject.id,
    );
    await memberPage.locator("[data-nav-view='inbox']").click();
    await expect(
      memberPage.locator("[data-workbench-view='inbox']"),
    ).toBeVisible();

    // Comment via TimelineKit composer with IME-safe guard then a real submit.
    await openTaskFromList(adminPage, mainTask.id);
    const pane = adminPage.locator("aside[data-task-pane]");
    const timeline = pane.locator("timeline-kit");
    await timeline.locator("[data-comment-mode=markdown]").click();
    const commentInput = timeline.locator("[part~='composer'] textarea");
    await expect(commentInput).toBeVisible({ timeout: 10_000 });
    const initialCommentCount = await timeline.locator("[part~='comment']").count();
    await commentInput.fill(
      `IME guard check @${MEMBER_EMAIL} and @handle-mention`,
    );
    await commentInput.evaluate((element) => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      Object.defineProperty(event, "keyCode", { value: 229 });
      element.dispatchEvent(event);
    });
    await adminPage.waitForTimeout(350);
    expect(commentPosts).toBe(0);
    expect(await timeline.locator("[part~='comment']").count()).toBe(
      initialCommentCount,
    );

    await timeline.locator("[part~='submit-button']").click();
    await expect(timeline.locator("[part~='comment']")).toHaveCount(
      initialCommentCount + 1,
      { timeout: 10_000 },
    );
    expect(commentPosts).toBe(1);
    await pane.locator("[data-task-pane-close]").click();

    // The member receives the inbox item through SSE while already on Inbox.
    const mentionItemId = await waitForInboxItem(mainTask.id);
    const mentionItem = memberPage.locator(
      `[data-inbox-item="${mentionItemId}"]`,
    );
    await expect(mentionItem).toHaveAttribute("data-inbox-unread", "true");
    await expect(mentionItem).toContainText("Collaboration Main Task");
    const unreadBadge = memberPage.locator("[data-inbox-unread-count]");
    await expect(unreadBadge).not.toHaveText("0");

    // Mark the mention read, then navigate to the task from Inbox.
    await mentionItem.locator("[data-inbox-read]").click();
    await expect(mentionItem).toHaveAttribute("data-inbox-unread", "false", {
      timeout: 10_000,
    });
    await mentionItem.locator("[data-inbox-open]").click();
    await expect(memberPage.locator("aside[data-task-pane]")).toBeVisible();
    await expect(
      memberPage.locator("[data-task-pane-title]"),
    ).toHaveValue("Collaboration Main Task");
    await memberPage.locator("[data-task-pane-close]").click();

    // Access revocation: a mention exists, then the task moves to a private project.
    const revokeComment = await api<TaskCommentResponse>(
      server.baseURL,
      `/api/v1/tasks/${revokeTask.id}/comments`,
      {
        method: "POST",
        jar: adminJar,
        json: { body: `Pre-move notice @${MEMBER_EMAIL}` },
      },
    );
    expect(revokeComment.status).toBe(201);
    const revokeItemId = await waitForInboxItem(revokeTask.id);
    await expect(
      memberPage.locator(`[data-inbox-item="${revokeItemId}"]`),
    ).toBeVisible();

    const moved = await patchTask(server, adminJar, revokeTask.id, {
      projectId: vaultProject.id,
      expectedVersion: revokeTask.version,
    });
    expect(moved.status).toBe(200);
    await expect(
      memberPage.locator(`[data-inbox-item="${revokeItemId}"]`),
    ).toHaveCount(0, { timeout: 15_000 });
    const revokedDetail = await api<InboxItemResponse>(
      server.baseURL,
      `/api/v1/workspaces/${workspaceId}/inbox/${revokeItemId}`,
      { jar: memberJar },
    );
    expect(revokedDetail.status).toBe(404);

    // Approval request -> pending badges in List and Board -> approved badges.
    await openTaskFromList(adminPage, mainTask.id);
    await pane.locator("[data-pane-group=requests] > summary").click();
    await expect(pane.locator("[data-task-pane-approval-request]")).toBeVisible();
    await pane.locator("[data-task-pane-approval-note]").fill("E2E approval please");
    await pane.locator("[data-task-pane-approval-request-submit]").click();
    await expect(
      pane.locator("[data-task-pane-approval-status='pending']"),
    ).toBeVisible({ timeout: 10_000 });
    await adminPage.locator("[data-task-pane-close]").click();

    await expect(
      adminPage.locator(
        `[data-task-row="${mainTask.id}"] [data-approval-badge='pending']`,
      ),
    ).toBeVisible({ timeout: 15_000 });

    await adminPage.locator("[data-nav-view='board']").click();
    await expect(
      adminPage.locator(
        `[data-board-card="${mainTask.id}"] [data-approval-badge='pending']`,
      ),
    ).toBeVisible({ timeout: 15_000 });
    await adminPage.locator(`[data-board-card="${mainTask.id}"]`).click();
    await expect(adminPage.locator("aside[data-task-pane]")).toBeVisible();
    await expect(
      pane.locator("[data-task-pane-approval-approve]"),
    ).toBeVisible();
    await pane.locator("[data-task-pane-approval-approve]").click();
    await expect(
      pane.locator("[data-task-pane-approval-status='approved']"),
    ).toBeVisible({ timeout: 10_000 });
    await expect(timeline.locator("[part~='comment']")).toHaveCount(1, {
      timeout: 10_000,
    });
    await expect(timeline.locator("[part~='activity']")).toHaveCount(0);
    await pane.locator("[data-discussion=activity]").click();
    await expect(timeline.locator("[part~='activity']").filter({
      hasText: "Approval requested",
    })).toHaveCount(1, { timeout: 10_000 });
    await expect(timeline.locator("[part~='activity']").filter({
      hasText: "Approval decided",
    })).toHaveCount(1, { timeout: 10_000 });
    await adminPage.locator("[data-task-pane-close]").click();

    await expect(
      adminPage.locator(
        `[data-board-card="${mainTask.id}"] [data-approval-badge='approved']`,
      ),
    ).toBeVisible({ timeout: 15_000 });
    await adminPage.locator("[data-nav-view='list']").click();
    await expect(
      adminPage.locator(
        `[data-task-row="${mainTask.id}"] [data-approval-badge='approved']`,
      ),
    ).toBeVisible({ timeout: 15_000 });

    // Delete a task and a note, then verify Viewer sees no trash write controls.
    const deleteTrashTask = await api(
      server.baseURL,
      `/api/v1/tasks/${trashTask.id}?expectedVersion=1`,
      { method: "DELETE", jar: adminJar },
    );
    expect(deleteTrashTask.status).toBe(200);
    const unversionedDelete = await api(
      server.baseURL,
      `/api/v1/notes/${trashNote.id}`,
      { method: "DELETE", jar: adminJar, json: {} },
    );
    expect(unversionedDelete.status).toBe(400);
    const deleteTrashNote = await api(
      server.baseURL,
      `/api/v1/notes/${trashNote.id}`,
      { method: "DELETE", jar: adminJar, json: { expectedVersion: trashNote.version } },
    );
    expect(deleteTrashNote.status).toBe(200);

    await signIn(
      viewerPage,
      server.baseURL,
      VIEWER_EMAIL,
      USER_PASSWORD,
      healthViewer,
    );
    await selectWorkspaceAndProject(
      viewerPage,
      workspaceId,
      collabProject.id,
    );
    await openTaskFromList(viewerPage, mainTask.id);
    const viewerTimeline = viewerPage.locator("aside[data-task-pane] timeline-kit");
    await expect(viewerTimeline.locator("[part~='comment']")).toHaveCount(1, {
      timeout: 10_000,
    });
    await expect(viewerTimeline.locator("[part~='composer']")).toBeHidden();
    await expect(viewerTimeline.locator("[part~='composer'] textarea")).toHaveCount(0);
    await expect(viewerTimeline.locator("[part~='submit-button']")).toHaveCount(0);
    await expect(viewerTimeline.locator("[part~='entry-action']")).toHaveCount(0);
    await expect(
      viewerPage.locator("[data-task-pane-approval-request]"),
    ).toHaveCount(0);
    await expect(
      viewerPage.locator("[data-task-pane-approval-approve]"),
    ).toHaveCount(0);
    await expect(
      viewerPage.locator("[data-task-pane-approval-reject]"),
    ).toHaveCount(0);
    await viewerPage.locator("[data-task-pane-close]").click();

    await viewerPage.locator("[data-nav-view='trash']").click();
    await expect(
      viewerPage.locator("[data-workbench-view='trash']"),
    ).toBeVisible();
    await expect(
      viewerPage.locator(`[data-trash-item-id="${trashTask.id}"]`),
    ).toBeVisible();
    await expect(
      viewerPage.locator(`[data-trash-item-id="${trashNote.id}"]`),
    ).toBeVisible();
    await expect(viewerPage.locator("[data-trash-restore]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-trash-purge]")).toHaveCount(0);

    // Admin Trash: restore the task into List and purge the note for good.
    await adminPage.locator("[data-nav-view='trash']").click();
    await expect(
      adminPage.locator("[data-workbench-view='trash']"),
    ).toBeVisible();
    const taskTrashRow = adminPage.locator(
      `[data-trash-item-id="${trashTask.id}"]`,
    );
    await expect(taskTrashRow).toBeVisible();
    await taskTrashRow.locator("[data-trash-restore]").click();
    await expect(taskTrashRow).toHaveCount(0, { timeout: 10_000 });
    const noteTrashRow = adminPage.locator(
      `[data-trash-item-id="${trashNote.id}"]`,
    );
    await expect(noteTrashRow).toBeVisible();
    await noteTrashRow.locator("[data-trash-purge]").click();
    await expect(noteTrashRow).toHaveCount(0, { timeout: 10_000 });

    await adminPage.locator("[data-nav-view='list']").click();
    await expect(
      adminPage.locator(`[data-task-row="${trashTask.id}"]`),
    ).toBeVisible({ timeout: 10_000 });

    await assertCleanHealth(adminPage, healthAdmin);
    await assertCleanHealth(memberPage, healthMember);
    await assertCleanHealth(viewerPage, healthViewer);
  } finally {
    await adminCtx.close();
    await memberCtx.close();
    await viewerCtx.close();
  }
});
