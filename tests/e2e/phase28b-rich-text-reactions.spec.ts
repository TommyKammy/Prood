import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  USER_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Phase 28 PR-B: rich Markdown descriptions, Nobita-lite editor, XSS escaping, rich comments, locale switch, delete redaction, and reactions", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      if (/content security policy|csp/i.test(msg.text())) {
        cspViolations.push(msg.text());
      } else if (!/401 \(Unauthorized\)/.test(msg.text())) {
        consoleErrors.push(msg.text());
      }
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    } else {
      consoleErrors.push(err.message);
    }
  });

  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Phase 28B WS", "p28b-e2e");
    await inviteUser(server, adminJar, ws.id, "viewer-p28b@example.com", "viewer");
    const project = await createProject(server, adminJar, ws.id, "Rich Text Project");
    const task = await createTask(server, adminJar, project.id, {
      title: "Phase 28B Task",
      description: [
        "# Spec Heading",
        "",
        "Paragraph with **bold** and <script>window.__xss=1</script> literal text.",
        "",
        "- [ ] Check one",
        "- [x] Check two",
      ].join("\n"),
    });

    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(
      `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list&task=${task.id}`,
    );

    const pane = page.locator("aside[data-task-pane]");
    await expect(pane.locator("[data-task-pane-title]")).toBeVisible();

    // 1. Default Rich preview renders Markdown safely and escapes raw HTML
    const preview = pane.locator("[data-task-desc-preview]");
    await expect(preview).toBeVisible();
    await expect(preview.locator("h3.prood-md-h1")).toContainText("Spec Heading");
    await expect(preview.locator("strong")).toContainText("bold");
    await expect(preview).toContainText("<script>window.__xss=1</script>");
    expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();

    // Toggle interactive checklist item and save
    const firstCheck = preview.locator('input[data-md-checklist-line="4"]');
    await expect(firstCheck).not.toBeChecked();
    await firstCheck.check();
    await expect(pane.locator("[data-task-pane-dirty-indicator]")).toBeHidden();
    await expect(pane.locator('[data-task-pane-dirty-bar][data-dirty="false"]')).toBeAttached();

    // Activate Nobita-lite rich editor (lazy load, zero CSP violations)
    await preview.click();
    const richEditor = pane.locator("[data-task-desc-editor]");
    await expect(richEditor).toBeVisible();
    await expect(pane.locator("[data-task-desc-editor] .nb-page")).toBeVisible({
      timeout: 15_000,
    });

    // Switch to Markdown mode and confirm canonical Markdown preserved
    await pane.locator('[data-task-desc-mode="markdown"]').click();
    await expect(pane.locator("[data-task-pane-description]")).toHaveValue(/- \[x\] Check one/);
    await pane.locator('[data-task-desc-mode="rich"]').click();
    await expect(pane.locator("[data-task-desc-preview]")).toBeVisible();

    // 2. Add task reaction, verify Escape closes picker without closing TaskPane, persist across reload
    const taskReactions = pane.locator("[data-task-reactions]");
    await expect(taskReactions).toBeVisible();
    await taskReactions.locator("[data-reaction-add]").click();
    await expect(taskReactions.locator("[data-reaction-picker]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(taskReactions.locator("[data-reaction-picker]")).toHaveCount(0);
    await expect(pane).toBeVisible();

    await taskReactions.locator("[data-reaction-add]").click();
    await taskReactions.locator('[data-reaction-pick="thumbs_up"]').click();
    await expect(taskReactions.locator('[data-reaction-chip="thumbs_up"]')).toContainText("1");
    await expect(taskReactions.locator('[data-reaction-chip="thumbs_up"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // 3. Comment composer toolbar + Preview toggle (collapse resets preview cleanly without bricking)
    await pane.locator("[data-comment-mode=markdown]").click();
    const composer = pane.locator("timeline-kit textarea");
    await composer.click();
    const composerToolbar = pane.locator("[data-composer-md-toolbar]");
    await expect(composerToolbar).toBeVisible();
    await composerToolbar.locator("[data-composer-md-toolbar-preview]").click();
    await expect(pane.locator("[data-composer-preview]")).toBeVisible();
    // Click outside to collapse empty composer -> textarea must reappear cleanly (not bricked)
    await pane.locator("[data-task-pane-title]").click();
    await expect(pane.locator("[data-composer-preview]")).toBeHidden();
    await expect(composer).toBeVisible();

    // 4. Post a rich Markdown comment via API, reload, verify rich render + comment reaction
    const commentRes = await api<{ comment: { id: string; version: number } }>(
      server.baseURL,
      `/api/v1/tasks/${task.id}/comments?workspaceId=${ws.id}`,
      {
        method: "POST",
        jar: adminJar,
        json: { body: "Hello **team** <img src=x onerror=window.__xss=2>" },
      },
    );
    expect(commentRes.status).toBe(201);
    const commentId = commentRes.data.comment.id;

    await page.reload();
    await expect(pane.locator("[data-task-pane-title]")).toBeVisible();
    await expect(taskReactions.locator('[data-reaction-chip="thumbs_up"]')).toContainText("1");

    // Check rendered Markdown & reaction bar inside TimelineKit shadow DOM
    const commentBody = pane.locator(`[data-comment-body="${commentId}"]`);
    await expect(commentBody).toBeVisible();
    await expect(commentBody.locator("strong")).toContainText("team");
    await expect(commentBody).toContainText("<img src=x onerror=window.__xss=2>");
    expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();

    const cmtReactions = commentBody.locator(`[data-comment-reactions="${commentId}"]`);
    await cmtReactions.locator("[data-reaction-add]").click();
    await cmtReactions.locator('[data-reaction-pick="rocket"]').click();
    await expect(cmtReactions.locator('[data-reaction-chip="rocket"]')).toContainText("1");

    // 5. Switch locale EN -> JA -> EN and verify rich comments & reactions remain mounted
    await page.evaluate(() => {
      document.documentElement.lang = "ja";
    });
    await expect(commentBody.locator("strong")).toContainText("team");
    await expect(cmtReactions.locator('[data-reaction-chip="rocket"]')).toContainText("1");
    await page.evaluate(() => {
      document.documentElement.lang = "en";
    });

    // 6. Viewer sees BOTH task and comment reactions read-only
    await page.context().clearCookies();
    await loginPage(page, server.baseURL, "viewer-p28b@example.com", USER_PASSWORD);
    await page.goto(
      `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list&task=${task.id}`,
    );
    await expect(pane.locator("[data-task-pane-title]")).toBeVisible();
    await expect(taskReactions.locator('[data-reaction-chip="thumbs_up"]')).toContainText("1");
    await expect(taskReactions.locator("[data-reaction-add]")).toHaveCount(0);
    await expect(pane.locator(`[data-comment-reactions="${commentId}"] [data-reaction-chip="rocket"]`)).toContainText("1");
    await expect(pane.locator(`[data-comment-reactions="${commentId}"] [data-reaction-add]`)).toHaveCount(0);
    await expect(pane.locator('[data-task-desc-mode="rich"]')).toBeHidden();
    await expect(pane.locator('[data-task-desc-mode="markdown"]')).toBeHidden();

    // 7. Delete reacted comment -> redaction hides body and reactions across reload
    const delRes = await api(
      server.baseURL,
      `/api/v1/tasks/${task.id}/comments/${commentId}?workspaceId=${ws.id}`,
      {
        method: "DELETE",
        jar: adminJar,
        json: { expectedVersion: commentRes.data.comment.version },
      },
    );
    expect(delRes.status).toBe(200);
    await page.reload();
    await expect(pane.locator("[data-task-pane-title]")).toBeVisible();
    await expect(pane.locator(`[data-comment-body="${commentId}"]`)).toHaveCount(0);
    await expect(pane.locator(`[data-comment-reactions="${commentId}"]`)).toHaveCount(0);

    expect(cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
