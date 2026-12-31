import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  defaultWorkspaceClock,
  startE2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Phase 26.5 Batch 1: tab overflow indicators and overview CSP/avatars/dates", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    }
  });

  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Polish WS", "polish-ws");
    const project = await createProject(server, jar, ws.id, "Polish Project");
    await createTask(server, jar, project.id, {
      title: "Dated task",
      startOn: "2026-12-02",
      dueOn: "2026-12-21",
    });

    await page.setViewportSize({ width: 1086, height: 800 });
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
    await expect(page.locator("[data-tab-revision]")).toBeVisible();

    // UX-190a: Desktop 1086px shows overflow indicator when tabs clip horizontally.
    const scroller = page.locator(".prood-view-tab-scroller");
    const moreBtn = page.locator("[data-views-more]");
    const desktopHasOverflow = await page.locator(".prood-view-tab-list").evaluate(
      (node) => node.scrollWidth > node.clientWidth + 2,
    );
    if (desktopHasOverflow) {
      await expect(scroller).toHaveAttribute("data-overflow-right", "true");
      await expect(moreBtn).toHaveClass(/is-has-overflow/);
      await expect(moreBtn).toHaveAttribute("data-overflow-count", /^[1-9]\d*$/);
      await expect(page.locator('[data-tab-scroll="next"]')).toBeVisible();
    }

    // Open overflow menu and jump to Overview.
    await moreBtn.click();
    await page.locator('[data-tab-open="overview"]').click();
    await expect(page.locator('[data-testid="project-overview-view"]')).toBeVisible();

    // UX-190d: Overview avatars have non-transparent backgrounds and zero CSP violations.
    const avatarBg = await page.locator(".prood-overview-avatar").first().evaluate((el) => {
      return getComputedStyle(el).backgroundColor;
    });
    expect(avatarBg).not.toBe("rgba(0, 0, 0, 0)");
    expect(avatarBg).not.toBe("transparent");

    // UX-190d: Inferred date tokens stay on a single line (no mid-date wrapping).
    const tokenWrapped = await page
      .locator("[data-overview-inferred-dates] .prood-date-token")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getClientRects().length),
      );
    expect(tokenWrapped.length).toBeGreaterThanOrEqual(2);
    for (const rects of tokenWrapped) {
      expect(rects).toBe(1);
    }

    // UX-190a: Mobile 390px definitely overflows and shows compact overflow count.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(scroller).toHaveAttribute("data-overflow-right", "true");
    await expect(moreBtn).toHaveClass(/is-has-overflow/);
    await expect(moreBtn.locator(".prood-tab-more-compact")).toBeVisible();
    await expect(moreBtn.locator(".prood-tab-more-full")).toBeHidden();

    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});

test("Phase 26.5 Batch 2: task pane collapse, list click/dblclick/F2/mobile open, board menus", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    }
  });

  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Batch2 WS", "batch2-ws");
    const project = await createProject(server, jar, ws.id, "Batch2 Project");
    const sectionRes = await api<{ section: { id: string } }>(
      server.baseURL,
      `/api/v1/projects/${project.id}/sections`,
      { method: "POST", jar, json: { name: "Temp section" } },
    );
    const tempSectionId = sectionRes.data.section.id;
    const parent = await createTask(server, jar, project.id, {
      title: "Parent task",
    });
    await createTask(server, jar, project.id, {
      title: "Child task",
      parentTaskId: parent.id,
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
    await expect(page.locator(`[data-task-row="${parent.id}"]`)).toBeVisible();

    // UX-190c: Single-click on title opens task detail pane.
    const titleBtn = page.locator(`[data-inline-edit-title="${parent.id}"]`);
    await titleBtn.click();
    const pane = page.locator("[data-task-pane]");
    await expect(pane).toBeVisible();
    await expect(pane.locator("[data-task-pane-title]")).toHaveValue("Parent task");

    // UX-190b: Comment composer starts collapsed and expands on focus.
    await expect(pane).toHaveAttribute("data-composer-expanded", "false");
    const composerBox = await pane.locator("timeline-kit").evaluate((host) => {
      const composer = host.shadowRoot?.querySelector('[part="composer"]') as HTMLElement | null;
      return composer ? composer.getBoundingClientRect().height : 999;
    });
    expect(composerBox).toBeLessThanOrEqual(80);
    await pane.locator("[data-comment-start]").focus();
    await expect(pane).toHaveAttribute("data-composer-expanded", "true");
    await pane.locator("[data-task-pane-close]").click();
    await expect(pane).toBeHidden();

    // UX-190c: Double-click and F2 enter inline title edit.
    await titleBtn.dblclick();
    const inlineInput = page.locator(`[data-inline-title-input="${parent.id}"]`);
    await expect(inlineInput).toBeFocused();
    await inlineInput.press("Escape");

    await page.locator(`[data-task-row="${parent.id}"]`).focus();
    await page.locator(`[data-task-row="${parent.id}"]`).press("F2");
    await expect(inlineInput).toBeFocused();
    await inlineInput.press("Escape");

    // UX-190c: Mobile 390px always shows the open (↗) button ::before content.
    await page.setViewportSize({ width: 390, height: 844 });
    const openBeforeContent = await page
      .locator(`[data-list-open-task="${parent.id}"]`)
      .evaluate((el) => getComputedStyle(el, "::before").content);
    expect(openBeforeContent).not.toBe("none");

    // UX-190f: Board card is compact, copy ID is in card menu, subtask-excluded note shown.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=board`);
    const card = page.locator(`[data-board-card="${parent.id}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator(".prood-board-card-meta .prood-copy-btn")).toHaveCount(0);
    const cardHeight = (await card.boundingBox())!.height;
    expect(cardHeight).toBeLessThan(120);
    await expect(page.locator("[data-board-subtask-note]")).toBeVisible();
    await page.locator(`[data-board-card-menu="${parent.id}"]`).click();
    await expect(
      page.locator(`[data-board-card-menu-panel="${parent.id}"] .prood-copy-btn`),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    // UX-190f: Section menu delete shows inline delete-impact confirmation and cancel hides it.
    await page.locator(`[data-board-section-menu="${tempSectionId}"]`).click();
    await page.locator(`[data-board-delete-section="${tempSectionId}"]`).click();
    const confirmBox = page.locator(`[data-board-delete-confirm-box="${tempSectionId}"]`);
    await expect(confirmBox).toBeVisible();
    await page.locator(`[data-board-cancel-delete-section="${tempSectionId}"]`).click();
    await expect(confirmBox).toHaveCount(0);

    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});

test("Phase 26.5 Batch 3: calendar span bars/filter popover, automation Japanese name/clean init, unified toolbar & shortcuts", async ({
  page,
}) => {
  const clock = defaultWorkspaceClock();
  const server = await startE2EServer({ now: clock.now });
  const cspViolations: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    }
  });

  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Batch3 WS", "batch3-ws");
    const project = await createProject(server, jar, ws.id, "Batch3 Project");
    const monthPrefix = clock.today.slice(0, 7);
    const multiTask = await createTask(server, jar, project.id, {
      title: "Sprint window",
      startOn: `${monthPrefix}-10`,
      dueOn: `${monthPrefix}-13`,
    });
    await createTask(server, jar, project.id, {
      title: "Undated backlog",
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);

    // UX-190h: Unified '?' shortcuts trigger works on List, Board, Timeline, and Calendar.
    for (const view of ["list", "board", "timeline", "calendar"] as const) {
      await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=${view}`);
      const trigger = page.locator("[data-shortcuts-trigger]");
      await expect(trigger).toBeVisible();
      await trigger.click();
      await expect(page.locator("[data-shortcuts-dialog]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-shortcuts-dialog]")).toBeHidden();
    }

    // UX-190g: Calendar renders multi-day span bar (no inline style), nowrap Schedule today, unified filter popover.
    const spanBars = page.locator(`.prood-calendar-span-bar[data-calendar-task="${multiTask.id}"]`);
    await expect(spanBars.first()).toBeVisible();
    const spanCount = await spanBars.count();
    expect(spanCount).toBeGreaterThanOrEqual(1);
    expect(spanCount).toBeLessThanOrEqual(2);
    const hasInlineStyle = await spanBars.evaluateAll((nodes) =>
      nodes.some((n) => n.hasAttribute("style")),
    );
    expect(hasInlineStyle).toBe(false);

    const scheduleTodayBox = await page.locator("[data-calendar-schedule]").first().boundingBox();
    expect(scheduleTodayBox).not.toBeNull();
    expect(scheduleTodayBox!.height).toBeLessThanOrEqual(40);

    await page.locator('[data-calendar-tool="filter"]').click();
    await expect(page.locator('[data-list-panel="filter"]')).toBeVisible();
    await page.keyboard.press("Escape");

    // UX-190e: Automation starts clean with zero conflict warnings, localized trigger label, and supports Japanese names.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=automation`);
    await expect(page.locator('[data-testid="automation-studio"]')).toBeVisible();
    await expect(page.locator('[data-testid="automation-conflict-warnings"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="automation-branch-flow"]')).not.toContainText("task.created");
    await expect(page.locator('[data-testid="automation-branch-flow"]')).not.toContainText("status.changed");

    await page.fill('[data-testid="automation-rule-name"]', "完了時にレビュー依頼");
    await expect(page.locator('[data-testid="automation-rule-slug"]')).toBeVisible();
    await page.click('[data-testid="automation-btn-publish"]');
    await expect(page.locator('[data-testid="automation-rule-list"]')).toContainText("完了時にレビュー依頼");

    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});

test("Phase 26.5 Batch 4: settings scopes/icon picker, home/inbox empty CTAs, sidebar theme toggle, ja statuses, login bootstrap hidden", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    }
  });

  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Batch4 WS", "batch4-ws");
    const project = await createProject(server, jar, ws.id, "Batch4 Project");

    await page.setViewportSize({ width: 1280, height: 800 });

    // UX-190j (V12): A late profile hides Initial setup without interrupting typing.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/v1/auth/profile", async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    const email = page.locator('input[name="email"]');
    try {
      await page.goto(server.baseURL);
      await expect(page.locator("[data-login-form]")).toBeVisible();
      await expect(page.locator('[data-auth-mode-tab="sign-in"]')).toBeVisible();
      await email.fill(ADMIN_EMAIL.slice(0, 3));
    } finally {
      release();
    }
    await expect(page.locator('[data-auth-mode-tab="bootstrap"]')).toHaveCount(0);
    await expect(email).toBeFocused();
    await page.keyboard.type(ADMIN_EMAIL.slice(3));
    await expect(email).toHaveValue(ADMIN_EMAIL);

    await page.fill('input[name="password"]', ADMIN_PASSWORD);
    await page.click("[data-login-form] button[type=submit]");
    await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();

    // UX-190j (V10): Theme toggle is directly visible in sidebar footer (1-click toggle).
    const themeBtn = page.locator("[data-sidebar-footer] [data-theme-toggle]");
    await expect(themeBtn).toBeVisible();
    await themeBtn.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await themeBtn.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // UX-190j (V10): Home empty state has CTAs and 0-count approvals KPI navigates to Inbox Approvals.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&view=home`);
    await expect(page.locator("[data-home-empty-tasks]")).toBeVisible();
    await page.locator('[data-workbench-kpi="approvals"]').click();
    await expect(page.locator('[data-inbox-filter="approvals"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-inbox-empty-cta]")).toBeVisible();

    // UX-190i (V9): Settings 3-scope separation & SVG icon picker save.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=settings`);
    await expect(page.locator('[data-settings-scope="project"]')).toBeVisible();
    await expect(page.locator('[data-settings-scope="personal"]')).toBeVisible();
    await expect(page.locator('[data-settings-scope="workspace"]')).toBeVisible();
    await page.locator('[data-proj-icon-option="rocket"]').click();
    await page.locator("[data-proj-edit-save]").click();
    await expect(page.locator('[data-proj-icon-option="rocket"]')).toHaveAttribute("aria-pressed", "true");

    // Switch locale to Japanese from Personal > Profile settings.
    await page.locator('[data-settings-category="profile"]').click();
    await page.locator('[data-locale-option="ja"]').click();
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");

    // UX-190j (V11): Creating a project in Japanese locale seeds 未着手 / 進行中 / 完了.
    const createResPromise = page.waitForResponse(
      (res) =>
        res.url().endsWith(`/api/v1/workspaces/${ws.id}/projects`) &&
        res.request().method() === "POST",
    );
    await page.locator("[data-toggle-new-project]").click();
    await page.locator("[data-new-project-name]").fill("日本語プロジェクト");
    await page.locator("[data-new-project-submit]").click();
    const createRes = await createResPromise;
    expect(createRes.status()).toBe(201);
    const createdJson = (await createRes.json()) as {
      project: { statuses: Array<{ name: string }> };
    };
    expect(createdJson.project.statuses.map((s) => s.name)).toEqual([
      "未着手",
      "進行中",
      "完了",
    ]);

    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});
