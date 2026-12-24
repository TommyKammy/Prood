import { expect, test, type Page } from "@playwright/test";
import type {
  CreateWorkspaceResponse,
  TaskCommentResponse,
} from "@prood/contracts";
import {
  MEMBER_EMAIL,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  inviteUser,
  startE2EServer,
  toggleSidebarTheme,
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
    (window as unknown as Record<string, unknown>).__proodTimelineCspViolations =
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
  const csp = await page.evaluate(
    () =>
      (
        window as unknown as {
          __proodTimelineCspViolations?: string[];
        }
      ).__proodTimelineCspViolations ?? [],
  );
  expect(csp, "Zero CSP violations under strict CSP").toEqual([]);
  expect(health.pageErrors, "Zero uncaught page errors").toEqual([]);
  expect(health.consoleErrors, "Zero console errors").toEqual([]);
}

async function signIn(
  page: Page,
  baseURL: string,
  email: string,
  password: string,
  health: PageHealth,
): Promise<string | null> {
  const response = await page.goto(baseURL);
  const cspHeader = response?.headers()["content-security-policy"] ?? null;
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await expect(page.locator("[data-nav-view='list']")).toBeVisible({
    timeout: 15_000,
  });
  health.consoleErrors.length = 0;
  return cspHeader;
}

async function selectWorkspaceAndProject(
  page: Page,
  workspaceId: string,
  projectId: string,
): Promise<void> {
  await page.locator("select").first().selectOption(workspaceId);
  await page.locator(`[data-project-id="${projectId}"]`).click();
  await expect(page.locator("[data-list-toolbar]")).toBeVisible({
    timeout: 10_000,
  });
}

async function openTask(page: Page, taskId: string): Promise<void> {
  const row = page.locator(`[data-task-row="${taskId}"]`);
  await row.waitFor();
  await row.locator("[data-list-open-task]").click();
  await expect(page.locator("aside[data-task-pane]")).toBeVisible({
    timeout: 10_000,
  });
}

function relativeLuminance(r: number, g: number, b: number): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number],
): number {
  const l1 = relativeLuminance(fg[0], fg[1], fg[2]);
  const l2 = relativeLuminance(bg[0], bg[1], bg[2]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("Stage 3.5 — TaskPane <timeline-kit>: strict CSP, permissions, edit/delete, expectedVersion conflict, keyboard, and WCAG AA contrast", async ({
  browser, browserName,
}) => {
  test.setTimeout(120_000);
  server = await startE2EServer();

  const adminJar = await bootstrapAdmin(server);
  const wsRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Stage35 WS", slug: "stage35-ws" },
    },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;

  const project = await createProject(
    server,
    adminJar,
    workspaceId,
    "Timeline Project",
    "workspace",
  );

  await inviteUser(server, adminJar, workspaceId, MEMBER_EMAIL, "member");
  await inviteUser(
    server,
    adminJar,
    workspaceId,
    "member-b@example.com",
    "member",
  );
  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");

  const createdTask = await createTask(server, adminJar, project.id, {
    title: "TimelineKit E2E Verification Task",
  });
  const taskId = createdTask.id;

  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const ctxViewer = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const pageViewer = await ctxViewer.newPage();
  const healthA = await attachHealthListeners(pageA);
  const healthB = await attachHealthListeners(pageB);
  const healthViewer = await attachHealthListeners(pageViewer);

  try {
    // 1. Strict CSP header & zero <style> elements inside <timeline-kit> shadowRoot.
    const cspHeader = await signIn(
      pageA,
      server.baseURL,
      MEMBER_EMAIL,
      USER_PASSWORD,
      healthA,
    );
    expect(cspHeader).toBe("default-src 'self'; frame-ancestors 'none'");
    await selectWorkspaceAndProject(pageA, workspaceId, project.id);
    await openTask(pageA, taskId);

    const timelineA = pageA.locator("aside[data-task-pane] timeline-kit");
    await timelineA.locator("[data-comment-mode=markdown]").click();
    const composerA = timelineA.locator("[part~='composer'] textarea");
    await expect(composerA).toBeVisible({ timeout: 10_000 });
    await expect(composerA).toBeInViewport({ ratio: 1 });
    const comments = pageA.locator("[data-discussion=comments]");
    const activity = pageA.locator("[data-discussion=activity]");
    const events = timelineA.locator("[part~=activity]");
    await expect(comments).toHaveAttribute("aria-pressed", "true");
    await expect(timelineA.locator(".status")).toContainText("No comments yet");
    await expect(events).toHaveCount(0);
    await expect(timelineA.locator("[part=composer-text]")).toBeVisible();
    await expect(timelineA.getByRole("combobox")).toHaveCount(0);
    await composerA.fill("Keep my draft");
    await pageA.locator("[data-task-pane-close]").click();
    const continueEditing = pageA.locator("[data-task-pane-leave-continue]");
    await expect(continueEditing).toBeFocused();
    await continueEditing.click();
    await expect(composerA).toHaveValue("Keep my draft");
    await activity.click();
    await expect(timelineA.getByRole("combobox")).toBeVisible();
    await expect(events.first()).toBeVisible();
    await expect(events.first()).toContainText("Task created");
    await expect(composerA).toHaveValue("Keep my draft");
    await comments.click();
    await expect(events).toHaveCount(0);
    await expect(composerA).toHaveValue("Keep my draft");
    const fields = pageA.locator("[data-pane-group=fields]");
    await expect(fields).not.toHaveAttribute("open");
    await fields.locator("summary").click();
    await expect(composerA).toBeInViewport({ ratio: 1 });
    await fields.locator("[data-task-pane-progress]").scrollIntoViewIfNeeded();
    await expect(composerA).toBeInViewport({ ratio: 1 });
    await fields.locator("summary").click();

    const shadowStyleInfo = await timelineA.evaluate((el) => ({
      styleTagCount: el.shadowRoot?.querySelectorAll("style").length ?? -1,
      adoptedSheetCount: el.shadowRoot?.adoptedStyleSheets?.length ?? 0,
    }));
    expect(shadowStyleInfo.styleTagCount).toBe(0);
    expect(shadowStyleInfo.adoptedSheetCount).toBeGreaterThan(0);

    // 2. Member A posts a multiline, >2,000-char comment via <timeline-kit> composer and verifies full body + Show full text toggle.
    const longMultilineComment = `Initial comment from Member A\nSecond line preserved\n${"detail ".repeat(300)}\nTAIL_MARKER_2050`;
    await composerA.fill(longMultilineComment);
    await timelineA.locator("[part~='submit-button']").click();
    await expect(timelineA.locator("[part~='comment']")).toHaveCount(1, {
      timeout: 10_000,
    });
    const commentCard = timelineA.locator("[part~='comment']").first();
    await expect(commentCard).toContainText("Initial comment from Member A");
    await expect(commentCard).toContainText("Second line preserved");
    // Preview starts truncated at 2,000 code points; clicking "Show full text" reveals full text.
    const showMoreBtn = commentCard.locator("button").filter({ hasText: /Show full text/i });
    await expect(showMoreBtn).toBeVisible();
    await showMoreBtn.click();
    await expect(commentCard).toContainText("TAIL_MARKER_2050");
    // Verify newline preservation (not whitespace-flattened summary).
    const bodyText = await commentCard.evaluate((el) => el.textContent ?? "");
    expect(bodyText).toContain("Initial comment from Member A\nSecond line preserved");
    // Member A sees Edit & Delete on own comment.
    await expect(timelineA.locator("[part~='entry-action']")).toHaveCount(2);

    // 3. Member B opens the task -> sees NO Edit/Delete on Member A's comment.
    await signIn(
      pageB,
      server.baseURL,
      "member-b@example.com",
      USER_PASSWORD,
      healthB,
    );
    await selectWorkspaceAndProject(pageB, workspaceId, project.id);
    await openTask(pageB, taskId);
    const timelineB = pageB.locator("aside[data-task-pane] timeline-kit");
    await expect(timelineB.locator("[part~='comment']")).toHaveCount(1, {
      timeout: 10_000,
    });
    await expect(timelineB.locator("[part~='entry-action']")).toHaveCount(0);

    // 4. Viewer opens the task -> readonly, no composer, no entry actions.
    await signIn(
      pageViewer,
      server.baseURL,
      VIEWER_EMAIL,
      USER_PASSWORD,
      healthViewer,
    );
    await selectWorkspaceAndProject(pageViewer, workspaceId, project.id);
    await openTask(pageViewer, taskId);
    const timelineV = pageViewer.locator("aside[data-task-pane] timeline-kit");
    await expect(timelineV.locator("[part~='comment']")).toHaveCount(1, {
      timeout: 10_000,
    });
    await expect(timelineV.locator("[part~='composer']")).toBeHidden();
    await expect(timelineV.locator("[part~='composer'] textarea")).toHaveCount(0);
    await expect(timelineV.locator("[part~='submit-button']")).toHaveCount(0);
    await expect(timelineV.locator("[part~='entry-action']")).toHaveCount(0);

    // 5. Light & Dark WCAG AA contrast (>= 4.5:1) on submit button & entry-action button.
    const measureButtonContrast = async (page: Page, selector: string) => {
      return page
        .locator("aside[data-task-pane] timeline-kit")
        .evaluate(async (el, sel) => {
          const btn = el.shadowRoot?.querySelector(sel) as HTMLElement | null;
          if (!btn) return null;
          // Wait for any CSS color/background transitions (e.g. TimelineKit's 120ms button transition) to settle after theme changes.
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
          const running = [
            ...btn.getAnimations(),
            ...(btn.parentElement?.getAnimations() ?? []),
          ];
          if (running.length > 0) {
            await Promise.all(
              running.map((anim) => anim.finished.catch(() => undefined)),
            );
          }
          const parseRgb = (css: string): [number, number, number] | null => {
          const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (!m) return null;
          return [Number(m[1]), Number(m[2]), Number(m[3])];
        };
        const style = getComputedStyle(btn);
        let bg = parseRgb(style.backgroundColor);
        let bgCss = style.backgroundColor;
        if (!bg || bgCss.includes("rgba(0, 0, 0, 0)")) {
          let p: Element | null = btn.parentElement;
          while (p) {
            const ps = getComputedStyle(p);
            if (!ps.backgroundColor.includes("rgba(0, 0, 0, 0)")) {
              bg = parseRgb(ps.backgroundColor);
              break;
            }
            p = p.parentElement;
          }
          if (!bg) {
            const hostBg = getComputedStyle(el.parentElement ?? el).getPropertyValue("--timeline-surface").trim();
            bg = parseRgb(getComputedStyle(document.body).backgroundColor);
            void hostBg;
          }
        }
        return {
          fg: parseRgb(style.color),
          bg,
        };
      }, selector);
    };

    // Light mode contrast
    const lightSubmit = await measureButtonContrast(pageA, "[part~='submit-button']");
    const lightAction = await measureButtonContrast(pageA, "[part~='entry-action']");
    expect(lightSubmit?.fg && lightSubmit?.bg).toBeTruthy();
    expect(lightAction?.fg && lightAction?.bg).toBeTruthy();
    expect(contrastRatio(lightSubmit!.fg!, lightSubmit!.bg!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightAction!.fg!, lightAction!.bg!)).toBeGreaterThanOrEqual(4.5);

    // Change theme from the sidebar in comparison mode and audit the open discussion.
    await pageA.locator("[data-task-pane-more]").click();
    await pageA.locator("[data-task-pane-more-compare]").click();
    await toggleSidebarTheme(pageA);
    await expect(timelineA).toHaveAttribute("theme", "dark");
    const darkSubmit = await measureButtonContrast(pageA, "[part~='submit-button']");
    const darkAction = await measureButtonContrast(pageA, "[part~='entry-action']");
    expect(darkSubmit?.fg && darkSubmit?.bg).toBeTruthy();
    expect(darkAction?.fg && darkAction?.bg).toBeTruthy();
    expect(contrastRatio(darkSubmit!.fg!, darkSubmit!.bg!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkAction!.fg!, darkAction!.bg!)).toBeGreaterThanOrEqual(4.5);

    // 6. Real keyboard Tab navigation to Edit button -> verify :focus-visible ring -> Enter activates external edit dialog.
    const editBtn = timelineA
      .locator("[part~='entry-action']")
      .filter({ hasText: "Edit" })
      .first();
    // Verify "Show less" stays visible, then focus the button right before Edit (reaction add trigger)
    // and press Tab so browser enters keyboard modality (:focus-visible).
    await expect(timelineA.locator("button").filter({ hasText: /Show less/i }).first()).toBeVisible();
    await timelineA.locator("[data-reaction-add]").first().focus();
    // macOS WebKit uses Option+Tab to include buttons in keyboard navigation.
    await pageA.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
    await expect(editBtn).toBeFocused();
    const hasFocusOutline = await editBtn.evaluate((btn) => {
      const style = getComputedStyle(btn);
      return (
        btn.matches(":focus-visible") &&
        (style.outlineStyle !== "none" || style.boxShadow !== "none")
      );
    });
    expect(hasFocusOutline).toBe(true);
    await pageA.keyboard.press("Enter");

    const editDialog = pageA.locator("[data-task-pane-comment-edit-dialog]");
    await expect(editDialog).toBeVisible();
    // Verify edit dialog is outside <timeline-kit> shadow root.
    const editInput = pageA.locator("[data-task-pane-comment-edit-input]");
    await expect(editInput).toHaveValue(longMultilineComment);
    await expect(editDialog.locator(".nb-body")).toBeVisible();
    await editDialog.locator("[data-comment-edit-mode=markdown]").click();
    await editInput.fill("Edited comment from Member A");
    await pageA.locator("[data-task-pane-comment-save]").click();

    await expect(editDialog).toHaveCount(0);
    await expect(timelineA.locator("[part~='comment']")).toContainText(
      "Edited comment from Member A",
      { timeout: 10_000 },
    );

    // 7. expectedVersion conflict: Member A starts editing v2, Admin updates to v3 via API, Member A saves -> 409 banner, timeline intact.
    await editBtn.click();
    await expect(editDialog).toBeVisible();
    const commentId = await editDialog.getAttribute(
      "data-task-pane-comment-edit-dialog",
    );
    expect(commentId).toBeTruthy();

    const adminUpdate = await api<TaskCommentResponse>(
      server.baseURL,
      `/api/v1/tasks/${taskId}/comments/${commentId}?workspaceId=${workspaceId}`,
      {
        method: "PATCH",
        jar: adminJar,
        json: { body: "Admin v3 override", expectedVersion: 2 },
      },
    );
    expect(adminUpdate.status).toBe(200);

    await editDialog.locator("[data-comment-edit-mode=markdown]").click();
    await editInput.fill("Member A stale v2 edit");
    await pageA.locator("[data-task-pane-comment-save]").click();
    await expect(
      pageA.locator("[data-task-pane-comments-error]"),
    ).toBeVisible({ timeout: 10_000 });
    // Chromium logs the intentional 409 Conflict network response to console; verify and clear only that expected message.
    healthA.consoleErrors = healthA.consoleErrors.filter(
      (msg) => !msg.includes("409 (Conflict)"),
    );
    await expect(timelineA.locator("[part~='comment']")).toContainText(
      "Admin v3 override",
      { timeout: 10_000 },
    );
    await pageA.locator("[data-task-pane-comment-cancel]").click();

    // 8. Delete comment via external confirmation dialog -> tombstone rendered, actions removed.
    await timelineA.locator("[data-comment-mode=markdown]").click();
    const draft = timelineA.locator("textarea");
    await draft.fill("Keep this unrelated draft");
    const deleteBtn = timelineA
      .locator("[part~='entry-action']")
      .filter({ hasText: "Delete" })
      .first();
    await deleteBtn.click();
    const deleteDialog = pageA.locator("[data-task-pane-comment-delete-dialog]");
    await expect(deleteDialog).toBeVisible();
    await pageA.locator("[data-task-pane-comment-delete-confirm]").click();
    await expect(deleteDialog).toHaveCount(0);

    await expect(timelineA.locator("[part~='entry-action']")).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(timelineA.locator("[part~='list']")).toContainText(
      "Entry removed",
      { timeout: 10_000 },
    );
    await expect(timelineA.locator("[part~='list']")).not.toContainText(
      "Admin v3 override",
    );

    await expect(draft).toHaveValue("Keep this unrelated draft");
    await draft.fill("");

    // 9. Switch to Japanese locale via Settings while TaskPane stays preserved and verify live `dictionary: ja` re-render!
    await pageA.locator('[data-nav-view="settings"]').click();
    await pageA.locator('[data-settings-category="profile"]').click();
    await pageA.locator("[data-locale-toggle]").click();
    await pageA.locator('[data-nav-view="list"]').click();
    await expect(timelineA.locator("[part~='list']")).toContainText(
      "この項目は削除されました",
      { timeout: 10_000 },
    );

    await assertCleanHealth(pageA, healthA);
    await assertCleanHealth(pageB, healthB);
    await assertCleanHealth(pageViewer, healthViewer);
  } finally {
    await ctxA.close();
    await ctxB.close();
    await ctxViewer.close();
  }
});
