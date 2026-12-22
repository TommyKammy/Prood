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

test("Phase 28 PR-C (UX-209): 2-col container-query properties grid, compact empty description, extras badges, Option A expanded layout, and mobile 1-col", async ({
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

    // 1. Desktop 2-column primary grid verified via bounding boxes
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
        paneWidth: root.getBoundingClientRect().width,
        count: children.length,
        assignee: children[0] ? { left: children[0].left, top: children[0].top } : null,
        status: children[1] ? { left: children[1].left, top: children[1].top } : null,
        start: children[2] ? { left: children[2].left, top: children[2].top } : null,
        due: children[3] ? { left: children[3].left, top: children[3].top } : null,
        section: children[4] ? { left: children[4].left, top: children[4].top } : null,
        effort: children[5] ? { left: children[5].left, top: children[5].top } : null,
        est: box("[data-task-pane-estimate]"),
        act: box("[data-task-pane-actual]"),
      };
    });
    expect(gridMetrics.paneWidth).toBeGreaterThanOrEqual(440);
    expect(gridMetrics.count).toBe(6);
    expect(gridMetrics.assignee && gridMetrics.status).toBeTruthy();
    expect(gridMetrics.status!.left).toBeGreaterThan(gridMetrics.assignee!.left);
    expect(Math.abs(gridMetrics.status!.top - gridMetrics.assignee!.top)).toBeLessThan(20);
    expect(gridMetrics.due!.left).toBeGreaterThan(gridMetrics.start!.left);
    expect(gridMetrics.effort!.left).toBeGreaterThan(gridMetrics.section!.left);
    expect(gridMetrics.est && gridMetrics.act).toBeTruthy();
    expect(gridMetrics.act!.left).toBeGreaterThan(gridMetrics.est!.left);
    expect(Math.abs(gridMetrics.act!.top - gridMetrics.est!.top)).toBeLessThan(10);

    // 2. Single-project compact memberships
    await expect(pane.locator("[data-memberships]")).toHaveAttribute(
      "data-memberships-single",
      "true",
    );

    // 3. Group count badges (fields: milestone + progress = 2; requests: pending approval = 1)
    await expect(pane.locator('[data-pane-group-badge="fields"]')).toHaveText("2");
    await expect(pane.locator('[data-pane-group-badge="requests"]')).toHaveText("1");

    // 4. Empty description compact state -> click opens rich editor
    const descSection = pane.locator("[data-task-desc-section]");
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

    // 6. Mobile 390x844, 412x915, and 430x932 drop primary grid cleanly to 1 column with no horizontal overflow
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
              children.length === 6 &&
              Math.abs(children[1]!.left - children[0]!.left) < 10 &&
              children[1]!.top > children[0]!.top &&
              root.scrollWidth <= root.clientWidth + 1
            );
          }),
        )
        .toBe(true);
    }

    expect(cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
