import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Completion feedback stays within the task pane above the composer without moving the scroll area", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Completion feedback", "pane-completion");
    const project = await createProject(server, adminJar, ws.id, "Completion project");
    const task = await createTask(server, adminJar, project.id, {
      title: "Verify the completion notification",
      description: Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1}`).join("\n\n"),
    });
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list&task=${task.id}`);

    const pane = page.locator("[data-task-pane]");
    const expand = pane.locator("[data-task-pane-expand]");
    const toggle = pane.locator("[data-task-pane-complete-toggle]");
    const composer = pane.locator('timeline-kit [part~="composer"]');
    const toast = pane.locator("[data-completion-toast]");
    const viewport = { width: 390, height: 844 };

    for (const layout of ["side", "expanded", "mobile"]) {
      await test.step(layout, async () => {
        if (layout !== "side") await expand.click();
        if (layout === "mobile") await page.setViewportSize(viewport);
        await expect(pane).toHaveAttribute("aria-modal", "true");
        await expect(toggle).toHaveAttribute("aria-pressed", "false");
        await expect(composer).toBeVisible();
        await composer.locator("[data-comment-mode=markdown]").click();
        await composer.locator("textarea").fill("Keep this comment draft.");
        await pane.evaluate(el => { el.scrollTop = 180; });
        await expect(pane).toHaveJSProperty("scrollTop", 180);
        const button = (await toggle.boundingBox())!;
        // Click without Playwright auto-scrolling the sticky header into view.
        await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        await expect(toast).toBeInViewport({ ratio: 1 });
        const [paneRect, toastRect, composerRect] = await Promise.all([
          pane.boundingBox(), toast.boundingBox(), composer.boundingBox(),
        ]);
        expect(toastRect!.x).toBeGreaterThan(paneRect!.x);
        expect(toastRect!.x + toastRect!.width).toBeLessThan(paneRect!.x + paneRect!.width);
        expect(toastRect!.y + toastRect!.height).toBeLessThan(composerRect!.y);
        await expect(pane).toHaveJSProperty("scrollTop", 180);
        const layer = pane.locator(".prood-task-pane-toast-layer");
        const heights = await layer.evaluate(el => {
          const pane = el.closest("[data-task-pane]")!;
          const visibleHeight = pane.scrollHeight;
          el.setAttribute("hidden", "");
          const hiddenHeight = pane.scrollHeight;
          el.removeAttribute("hidden");
          return { visibleHeight, hiddenHeight };
        });
        expect(heights.visibleHeight).toBe(heights.hiddenHeight);
        await expect(composer.locator("textarea")).toHaveValue("Keep this comment draft.");
        await composer.locator("textarea").fill("");
        await toast.locator("[data-completion-action]").click();
        await expect(toggle).toHaveAttribute("aria-pressed", "false");
        await expect(toast.locator("[data-completion-action]")).toBeHidden();
      });
    }
  } finally {
    await server.close();
  }
});

test("Task detail prioritizes description and keeps secondary fields accessible on desktop and mobile", async ({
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
    const ws = await createWorkspace(server, adminJar, "Phase 28C WS", "p28c-e2e");
    const project = await createProject(server, adminJar, ws.id, "Restructure Project");
    const task = await createTask(server, adminJar, project.id, {
      title: "Phase 28C Layout Task",
      description: "",
      taskKind: "milestone",
      progress: 40,
    });

    await api(server.baseURL, `/api/v1/tasks/${task.id}/approvals?workspaceId=${ws.id}`, {
      method: "POST",
      jar: adminJar,
      json: { requestNote: "Review layout" },
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(
      `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list&task=${task.id}`,
    );

    const pane = page.locator("aside[data-task-pane]");
    await expect(pane.locator("[data-task-pane-title]")).toBeVisible();

    const fields = pane.locator("[data-pane-group=fields]");
    const requests = pane.locator("[data-pane-group=requests]");
    const related = pane.locator("[data-pane-group=related]");
    const descSection = pane.locator("[data-task-desc-section]");
    await expect(fields).toHaveJSProperty("open", false);
    await expect(related).toHaveJSProperty("open", false);
    await expect(requests).toHaveJSProperty("open", true);
    await expect(fields.locator("[data-task-pane-estimate]")).toBeHidden();
    await expect.poll(async () => Math.abs((await pane.boundingBox())!.x - 664)).toBeLessThan(1);
    const desktop = (await pane.boundingBox())!;
    expect(desktop.width).toBeCloseTo(608, 1);
    expect(desktop.y).toBe(8);
    expect(desktop.height).toBe(784);
    await expect(pane).toHaveCSS("border-top-right-radius", "12px");
    const gridMetrics = await pane.evaluate((root) => {
      const box = (sel: string) => {
        const el = root.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width };
      };
      const grid = root.querySelector('[data-task-pane-primary-grid="true"]');
      const children = grid ? Array.from(grid.children).map((c) => c.getBoundingClientRect()) : [];
      return {
        count: children.length,
        assignee: children[0] ? { left: children[0].left, top: children[0].top } : null,
        due: children[1] ? { left: children[1].left, top: children[1].top } : null,
        grid: box("[data-task-pane-primary-grid]"),
        description: box("[data-task-desc-section]"),
        fields: box("[data-pane-group=fields]"),
        related: box("[data-pane-group=related]"),
      };
    });
    expect(gridMetrics.count).toBe(2);
    expect(gridMetrics.assignee && gridMetrics.due).toBeTruthy();
    expect(gridMetrics.due!.left).toBeGreaterThan(gridMetrics.assignee!.left);
    expect(Math.abs(gridMetrics.due!.top - gridMetrics.assignee!.top)).toBeLessThan(20);
    expect(gridMetrics.description!.top).toBeGreaterThanOrEqual(gridMetrics.grid!.bottom);
    expect(gridMetrics.description!.bottom).toBeLessThanOrEqual(gridMetrics.fields!.top);
    expect(gridMetrics.description!.bottom).toBeLessThanOrEqual(gridMetrics.related!.top);

    await fields.locator(":scope > summary").click();
    const estimate = fields.locator("[data-task-pane-estimate]");
    const actual = fields.locator("[data-task-pane-actual]");
    await expect(estimate).toBeVisible();
    await expect(actual).toBeVisible();
    const [est, act] = await Promise.all([estimate.boundingBox(), actual.boundingBox()]);
    expect(act!.x).toBeGreaterThan(est!.x);
    expect(Math.abs(act!.y - est!.y)).toBeLessThan(10);
    await fields.locator(":scope > summary").click();

    // 2. Single-project compact memberships
    await related.locator(":scope > summary").click();
    await expect(related.locator("[data-memberships]")).toHaveAttribute(
      "data-memberships-single",
      "true",
    );

    // 3. Group count badges (fields: milestone + progress = 2; requests: pending approval = 1)
    await expect(pane.locator('[data-pane-group-badge="fields"]')).toHaveText("2");
    await expect(pane.locator('[data-pane-group-badge="requests"]')).toHaveText("1");

    // 4. Empty description compact state -> click opens rich editor
    await expect(descSection).toHaveAttribute("data-pane-desc-empty", "true");
    await expect(descSection).toHaveAttribute("data-pane-desc-editing", "false");
    await pane.locator("[data-task-desc-preview]").click();
    await expect(descSection).toHaveAttribute("data-pane-desc-editing", "true");
    await expect(pane.locator("[data-task-desc-editor] .nb-page")).toBeVisible({
      timeout: 15_000,
    });

    // 5. Option A full-screen expand keeps single vertical column (discussion below form body)
    await pane.locator("[data-task-pane-expand]").click();
    await expect(pane).toHaveClass(/is-expanded/);
    const expandedLayout = await pane.evaluate((root) => {
      const inner = root.querySelector(".prood-task-pane-inner")!.getBoundingClientRect();
      const formBody = root.querySelector("[data-task-pane-form-body]")!.getBoundingClientRect();
      const discussion = root.querySelector("[data-task-pane-timeline-section]")!.getBoundingClientRect();
      return {
        innerWidth: inner.width,
        formBottom: formBody.bottom,
        discussionTop: discussion.top,
      };
    });
    expect(expandedLayout.innerWidth).toBeLessThanOrEqual(921);
    expect(expandedLayout.discussionTop).toBeGreaterThanOrEqual(expandedLayout.formBottom - 2);

    // Collapse back to side pane
    await pane.locator("[data-task-pane-expand]").click();
    await expect(pane).not.toHaveClass(/is-expanded/);

    // 6. The two primary fields fit side by side on mobile without horizontal overflow.
    for (const vp of [
      { width: 390, height: 844 },
      { width: 412, height: 915 },
      { width: 430, height: 932 },
    ]) {
      await page.setViewportSize(vp);
      await expect
        .poll(async () =>
          pane.evaluate((root) => {
            const grid = root.querySelector('[data-task-pane-primary-grid="true"]');
            const children = grid ? Array.from(grid.children).map((c) => c.getBoundingClientRect()) : [];
            return (
              children.length === 2 &&
              children[1]!.left > children[0]!.left &&
              Math.abs(children[1]!.top - children[0]!.top) < 2 &&
              root.getBoundingClientRect().left === 0 &&
              root.getBoundingClientRect().width === window.innerWidth &&
              root.scrollWidth <= root.clientWidth + 1
            );
          }),
        )
        .toBe(true);
      await expect(pane.locator("[data-task-pane-close]")).toBeInViewport({ ratio: 1 });
    }

    expect(cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
