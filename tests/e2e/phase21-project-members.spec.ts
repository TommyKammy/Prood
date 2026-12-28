import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createWorkspace,
  inviteUser,
  startE2EServer,
  toggleSidebarTheme,
} from "./helpers.js";

test("Phase 21: header avatars, tooltip, popover, lead, sharing dialog, and revocation protection", async ({
  page,
  browser,
}) => {
  const server = await startE2EServer();
  const memberPage = await browser.newPage();
  const viewerPage = await browser.newPage();
  try {
    const adminJar = await bootstrapAdmin(server);
    const workspace = await createWorkspace(server, adminJar, "Phase 21", "phase21-ws");
    const project = await createProject(server, adminJar, workspace.id, "Alpha Launch");

    // Invite 6 additional users: 4 explicit members + 2 inherited workspace users
    const extraEmails = [
      "m1@example.com",
      "m2@example.com",
      "m3@example.com",
      "m4@example.com",
      "ws1@example.com",
      "ws2@example.com",
    ];
    for (const email of extraEmails) {
      await inviteUser(server, adminJar, workspace.id, email, "member");
    }
    await inviteUser(server, adminJar, workspace.id, VIEWER_EMAIL, "viewer");

    const wsMembersRes = await api<{ members: Array<{ userId: string; email: string }> }>(
      server.baseURL,
      `/api/v1/workspaces/${workspace.id}/members`,
      { jar: adminJar },
    );
    expect(wsMembersRes.status).toBe(200);
    const idByEmail = new Map(wsMembersRes.data.members.map((m) => [m.email, m.userId]));

    // Admin is already an explicit member from createProject; add 4 more => 5 explicit participants total.
    for (const email of ["m1@example.com", "m2@example.com", "m3@example.com", "m4@example.com"]) {
      const added = await api(server.baseURL, `/api/v1/projects/${project.id}/members`, {
        method: "POST",
        jar: adminJar,
        json: { userId: idByEmail.get(email), role: "member" },
      });
      expect(added.status).toBe(201);
    }

    const projectUrl = `${server.baseURL}/?workspace=${workspace.id}&project=${project.id}&view=list`;
    async function signIn(tab: Page, email: string, password: string) {
      await tab.goto(server.baseURL);
      // The auth profile replaces the initial form and removes the bootstrap tab.
      await expect(tab.locator("[data-login-form]")).toBeVisible();
      await expect(tab.locator('[data-auth-mode-tab="bootstrap"]')).toHaveCount(0);
      await tab.fill('input[name="email"]', email);
      await tab.fill('input[name="password"]', password);
      await tab.click("[data-login-form] button[type=submit]");
      await expect(tab.locator("[data-sidebar-toggle]")).toBeVisible();
      await tab.goto(projectUrl);
      await expect(tab.locator("[data-project-header] h1")).toHaveText("Alpha Launch");
    }

    await signIn(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    await signIn(memberPage, "m1@example.com", USER_PASSWORD);
    await signIn(viewerPage, VIEWER_EMAIL, USER_PASSWORD);

    // UX-135 & UX-136: 5 explicit participants -> 3 avatars + "+2" (inherited ws1/ws2/viewer NOT counted)
    const stack = page.locator(`[data-header-member-stack="${project.id}"]`);
    await expect(stack).toBeVisible();
    await expect(stack.locator("[data-header-member-avatar]")).toHaveCount(3);
    await expect(stack.locator("[data-header-members-overflow]")).toHaveText("+2");

    // UX-137: hover tooltip shows name & role (no email) and closes on Escape
    const firstAvatar = stack.locator("[data-header-member-avatar]").first();
    await firstAvatar.hover();
    const tooltip = page.locator("#prood-member-tooltip");
    await expect(tooltip).toBeVisible();
    const tipText = await tooltip.textContent();
    expect(tipText).not.toContain("@example.com");
    await page.keyboard.press("Escape");
    await expect(tooltip).toBeHidden();

    // Keyboard focus tooltip
    await firstAvatar.focus();
    await expect(tooltip).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(tooltip).toBeHidden();

    // UX-138: popover separates explicit participants from inherited workspace access; Escape returns focus
    const overflowBtn = stack.locator("[data-header-members-overflow]");
    await overflowBtn.click();
    const popover = page.locator(`[data-header-members-popover="${project.id}"]`);
    await expect(popover).toBeVisible();
    await expect(popover.locator("[data-header-member-row]")).toHaveCount(5);
    await expect(popover.locator("[data-header-inherited-details]")).toBeVisible();
    expect(await popover.textContent()).not.toContain("@example.com");
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(overflowBtn).toBeFocused();

    // Viewer sees read-only sharing dialog without add section or email exposure
    const viewerShareBtn = viewerPage.locator(`[data-header-share="${project.id}"]`);
    await viewerShareBtn.click();
    const viewerDialog = viewerPage.locator(`[data-project-share-dialog="${project.id}"]`);
    await expect(viewerDialog).toBeVisible();
    await expect(viewerDialog.locator("[data-share-add-section]")).toHaveCount(0);
    await expect(viewerDialog.locator("[data-share-visibility-badge]")).toBeVisible();
    expect(await viewerDialog.textContent()).not.toContain("@example.com");
    await viewerPage.keyboard.press("Escape");
    await expect(viewerDialog).toBeHidden();
    await expect(viewerShareBtn).toBeFocused();

    // UX-139, UX-140, UX-141: Admin opens share dialog, sets lead, searches & adds ws1
    const shareBtn = page.locator(`[data-header-share="${project.id}"]`);
    await shareBtn.click();
    const dialog = page.locator(`[data-project-share-dialog="${project.id}"]`);
    await expect(dialog).toBeVisible();

    const m2Id = idByEmail.get("m2@example.com")!;
    await dialog.locator("[data-share-lead-select]").selectOption(m2Id);
    await expect(dialog.locator(`[data-share-member-row="${m2Id}"] .prood-share-lead-badge`)).toBeVisible();

    // Search already-explicit member shows duplicate message
    const search = dialog.locator("[data-share-member-search]");
    await search.fill("m1@example.com");
    await expect(dialog.locator("[data-share-candidates-empty]")).toBeVisible();

    // Search & add ws1
    const ws1Id = idByEmail.get("ws1@example.com")!;
    await search.fill("ws1");
    await dialog.locator(`[data-share-candidates] [data-share-add-member="${ws1Id}"]`).click();
    await expect(dialog.locator(`[data-share-member-row="${ws1Id}"]`)).toBeVisible();

    // UX-142: Removing direct member while workspace-visible explains retained inherited access
    await dialog.locator(`[data-share-member-remove="${ws1Id}"]`).click();
    await expect(dialog.locator(`[data-share-remove-explanation="${ws1Id}"]`)).toBeVisible();
    await dialog.locator(`[data-share-member-remove-confirm="${ws1Id}"]`).click();
    await expect(dialog.locator(`[data-share-inherited-row="${ws1Id}"]`)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(shareBtn).toBeFocused();

    // A late member snapshot and a breakpoint change both rebuild the avatar controls.
    // Force that rebuild after Escape, while focus is back on the Share button.
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 375, height: viewport.height });
    await expect(stack.locator("[data-header-member-avatar]")).toHaveCount(2);
    await expect(shareBtn).toBeFocused();
    await page.setViewportSize(viewport);
    await expect(stack.locator("[data-header-member-avatar]")).toHaveCount(3);
    await expect(shareBtn).toBeFocused();

    // Lead avatar appears first in header
    await expect(stack.locator("[data-header-member-avatar]").first()).toHaveAttribute(
      "data-header-member-avatar",
      m2Id,
    );

    // Dark mode + Japanese + narrow 375px layout check
    await toggleSidebarTheme(page);
    await page.click("[data-nav-view=settings]");
    await page.click('[data-settings-category="profile"]');
    await page.click("[data-locale-toggle]");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await page.goto(projectUrl);
    await expect(page.locator("[data-header-share]")).toContainText("共有");
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(stack.locator("[data-header-member-avatar]")).toHaveCount(2);
    await expect(stack.locator("[data-header-members-overflow]")).toHaveText("+3");
    await expect(page.locator("[data-project-view-tabs]")).toBeVisible();

    // UX-143: Privatize & remove m1 from admin while holding a delayed member response on m1's tab
    const m1Id = idByEmail.get("m1@example.com")!;
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    const stalePayload = await (
      await api(server.baseURL, `/api/v1/projects/${project.id}/members`, { jar: adminJar })
    ).data;
    await memberPage.route(`**/api/v1/projects/${project.id}/members`, async (route) => {
      await staleGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(stalePayload),
      });
    }, { times: 1 });

    // Start a members refresh (via share dialog) that hangs on the delayed stale response
    try {
      await memberPage.locator(`[data-header-share="${project.id}"]`).click();
      await expect(memberPage.locator(`[data-project-share-dialog="${project.id}"]`)).toBeVisible();

      // Admin switches project to private and removes m1
      const privRes = await api(server.baseURL, `/api/v1/projects/${project.id}`, {
        method: "PATCH",
        jar: adminJar,
        json: { visibility: "private", expectedVersion: project.version },
      });
      expect(privRes.status).toBe(200);
      const version = (await api<{members: {userId: string; membershipVersion: string}[]}>(
        server.baseURL, `/api/v1/projects/${project.id}/members`, { jar: adminJar },
      )).data.members.find(m => m.userId === m1Id)!.membershipVersion;
      const remRes = await api(server.baseURL, `/api/v1/projects/${project.id}/members/${m1Id}?expectedMembershipVersion=${encodeURIComponent(version)}`, {
        method: "DELETE",
        jar: adminJar,
      });
      expect(remRes.status).toBe(200);

      // m1's share dialog & project header clear automatically via SSE
      await expect(memberPage.locator(`[data-project-share-dialog="${project.id}"]`)).toHaveCount(0);
      await expect(memberPage.locator(`[data-project-header="${project.id}"]`)).toHaveCount(0);

      // Releasing the delayed stale response MUST NOT resurrect the private project or its members
      releaseStale();
      await memberPage.waitForTimeout(300);
      await expect(memberPage.locator(`[data-project-header="${project.id}"]`)).toHaveCount(0);
      await expect(memberPage.locator(`[data-header-member-stack="${project.id}"]`)).toHaveCount(0);
    } finally {
      releaseStale();
    }
  } finally {
    await viewerPage.close();
    await memberPage.close();
    await server.close();
  }
});
