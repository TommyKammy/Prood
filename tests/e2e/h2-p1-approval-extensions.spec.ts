import { expect, test, type Browser, type Page } from "@playwright/test";
import { openProodU01App, type ProodU01App } from "../contracts/prood-u01-app.js";

const signal = () => new AbortController().signal;

async function openAuthedPage(
  browser: Browser,
  app: ProodU01App,
  userId: string,
): Promise<{ page: Page; close: () => Promise<void> }> {
  const session = await app.session(userId);
  const context = await browser.newContext({
    locale: "en-US",
    baseURL: app.baseUrl,
    extraHTTPHeaders: session.headers,
  });
  await context.addCookies(
    session.cookies.map((c) => ({ ...c, url: app.baseUrl })),
  );
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toDateTimeLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

async function createPendingDueChange(
  app: ProodU01App,
  requestedDueOn: string,
): Promise<{ operationId: string; requestId: string }> {
  const { operationId } = await app.host.openOperation({
    tenantId: app.scene.tenantId,
    actor: app.scene.requester,
    value: requestedDueOn,
  });
  const created = await app.host.approvals(app.scene.tenantId).create(
    {
      tenantId: app.scene.tenantId,
      operationId,
      approvalStepId: app.scene.approvalStepId,
      occurrence: 1,
      policyId: app.scene.policy.id,
      policyRevision: app.scene.policy.revision,
      runId: `run-${operationId}`,
      nodeId: "approve",
    },
    `e2e-create-${operationId}`,
    signal(),
  );
  expect(created.status).toBe("created");
  return {
    operationId,
    requestId: created.status === "created" ? created.requestId : "",
  };
}

test("H2-P1 E2E: send-back in Inbox -> returned state & resubmit in Task Detail", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    const { requestId } = await createPendingDueChange(app, "2027-02-20");

    // 1. Approver opens Inbox and clicks "Send back"
    const approverCtx = await openAuthedPage(browser, app, app.scene.approver);
    try {
      await approverCtx.page.goto(app.urls.inbox);
      const card = approverCtx.page.locator(
        `li[data-approval-request-id="${requestId}"]`,
      );
      await expect(card).toBeVisible();
      await card.locator(`[data-approval-return="${requestId}"]`).click();
      await expect(card).toHaveCount(0);
      await expect(
        approverCtx.page.locator("[data-workbench-notice]"),
      ).toContainText("Sent back for revision.");
    } finally {
      await approverCtx.close();
    }

    const receipt = await app.host.receipt(app.scene.tenantId, requestId);
    expect(receipt?.result).toBe("rejected");
    expect(receipt?.reason).toBe("returned");

    // 2. Requester opens Task Detail, sees "Sent back" status, and resubmits a new request
    const requesterCtx = await openAuthedPage(
      browser,
      app,
      app.scene.requester,
    );
    try {
      await requesterCtx.page.goto(app.urls.task);
      const statusEl = requesterCtx.page.locator("[data-due-change-status]");
      await expect(statusEl).toBeVisible();
      await expect(statusEl).toHaveAttribute("data-due-change-reason", "returned");
      await expect(statusEl).toContainText("Sent back");

      const resubmitBtn = requesterCtx.page.locator(
        "[data-due-change-resubmit]",
      );
      await expect(resubmitBtn).toBeVisible();
      await resubmitBtn.click();

      const dateInput = requesterCtx.page.locator("[data-due-change-date]");
      await expect(dateInput).toHaveValue("2027-02-20");
      await dateInput.fill("2027-02-26");
      const keys: string[] = [];
      await requesterCtx.page.route("**/due-change-requests*", async route => {
        if (route.request().method() !== "POST") return route.continue();
        keys.push(route.request().postDataJSON().idempotencyKey);
        if (keys.length === 1) return route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE" } } });
        await route.continue();
      });
      await requesterCtx.page.locator("[data-due-change-submit]").click();
      await expect(requesterCtx.page.locator("[data-task-pane-due-change-error]")).toBeVisible();
      await requesterCtx.page.reload();
      await resubmitBtn.click();
      await dateInput.fill("2027-02-26");
      await requesterCtx.page.locator("[data-due-change-submit]").click();

      await expect(statusEl).toHaveAttribute("data-due-change-status", "pending");
      expect(keys[0]).toBeTruthy();
      expect(keys).toEqual([keys[0], keys[0]]);
      await expect(requesterCtx.page.locator("[data-task-pane-due-change]")).toContainText(
        "2027-02-26",
      );
    } finally {
      await requesterCtx.close();
    }
  } finally {
    await app.close();
  }
});

test("H2-P1 E2E: admin reassigns pending approval in Inbox and replacement approves", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    const { admin } = await app.host.reassignment!.prepare(app.scene);
    const { requestId } = await createPendingDueChange(app, "2027-03-10");
    const slotKey = `${requestId}:${app.scene.approver}`;

    // 1. Admin opens Inbox, opens reassignment form, moves assignment to member
    const adminCtx = await openAuthedPage(browser, app, admin);
    try {
      await adminCtx.page.goto(app.urls.inbox);
      const adminSection = adminCtx.page.locator("[data-inbox-admin-approvals]");
      await expect(adminSection).toBeVisible();
      await adminSection.locator(`[data-reassign-open="${slotKey}"]`).click();

      await adminSection
        .locator(`[data-reassign-to="${slotKey}"]`)
        .selectOption(app.scene.member);
      await adminSection
        .locator(`[data-reassign-reason="${slotKey}"]`)
        .fill("Approver on vacation");
      await adminSection.locator(`[data-reassign-submit="${slotKey}"]`).click();

      await expect(
        adminCtx.page.locator("[data-workbench-notice]"),
      ).toContainText("Approval assignment moved.");
    } finally {
      await adminCtx.close();
    }

    // 2. Replacement (member) opens Inbox and approves
    const memberCtx = await openAuthedPage(browser, app, app.scene.member);
    try {
      await memberCtx.page.goto(app.urls.inbox);
      const card = memberCtx.page.locator(
        `li[data-approval-request-id="${requestId}"]`,
      );
      await expect(card).toBeVisible();
      await card.locator(`[data-approval-approve="${requestId}"]`).click();
      await expect(card).toHaveCount(0);
    } finally {
      await memberCtx.close();
    }

    const receipt = await app.host.receipt(app.scene.tenantId, requestId);
    expect(receipt?.result).toBe("approved");
    expect(receipt?.assignees).toEqual([app.scene.member]);
    expect(receipt?.reassignments).toHaveLength(1);
    expect(receipt?.reassignments?.[0]?.reason).toBe("Approver on vacation");
  } finally {
    await app.close();
  }
});

test("H2-P1 E2E: approver sets delegation in Settings, delegate approves in Inbox, approver revokes", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    const { requestId } = await createPendingDueChange(app, "2027-03-18");
    const settingsUrl = `/?workspace=${encodeURIComponent(app.scene.tenantId)}&view=settings`;
    const nowMs = app.host.clock.now();

    // 0. Member visits Settings before delegation exists, then navigates away to Inbox
    const memberCtx = await openAuthedPage(browser, app, app.scene.member);
    try {
      await memberCtx.page.goto(settingsUrl);
      await memberCtx.page.locator('[data-settings-category="approvals"]').click();
      const memberSection = memberCtx.page.locator(
        "[data-approval-delegations-section]",
      );
      await expect(memberSection).toBeVisible();
      await expect(
        memberSection.locator("[data-delegations-received] tr[data-delegation-row]"),
      ).toHaveCount(0);
      await memberCtx.page.locator('[data-nav-view="inbox"]').click();

      // 1. Approver creates delegation to member in Settings
      const approverCtx = await openAuthedPage(browser, app, app.scene.approver);
      try {
        await approverCtx.page.goto(settingsUrl);
        await approverCtx.page.locator('[data-settings-category="approvals"]').click();
        const section = approverCtx.page.locator(
          "[data-approval-delegations-section]",
        );
        await expect(section).toBeVisible();
        await section
          .locator("[data-delegation-to]")
          .selectOption(app.scene.member);
        await section
          .locator("[data-delegation-starts]")
          .fill(toDateTimeLocal(nowMs - 60 * 60_000));
        await section
          .locator("[data-delegation-ends]")
          .fill(toDateTimeLocal(nowMs + 24 * 60 * 60_000));
        await section.locator("[data-delegation-submit]").click();

        await expect(section).toContainText("Approval delegation saved.");
        await expect(
          section.locator("[data-delegations-granted] tr[data-delegation-row]"),
        ).toHaveCount(1);
      } finally {
        await approverCtx.close();
      }

      // 1b. Member returns to Settings (same session, no reload) and sees refreshed received delegation
      await memberCtx.page.locator('[data-nav-view="settings"]').click();
      await memberCtx.page.locator('[data-settings-category="approvals"]').click();
      await expect(
        memberSection.locator("[data-delegations-received] tr[data-delegation-row]"),
      ).toHaveCount(1);

      // 2. Member switches to Inbox, sees delegation badge, approves on behalf of approver
      await memberCtx.page.locator('[data-nav-view="inbox"]').click();
      await memberCtx.page.locator('[data-inbox-filter="approvals"]').click();
      const card = memberCtx.page.locator(
        `li[data-approval-request-id="${requestId}"][data-approval-on-behalf-of="${app.scene.approver}"]`,
      );
      await expect(card).toBeVisible();
      await expect(
        card.locator(`[data-delegation-badge="${app.scene.approver}"]`),
      ).toBeVisible();
      await card.locator(`[data-approval-approve="${requestId}"]`).click();
      await expect(card).toHaveCount(0);
    } finally {
      await memberCtx.close();
    }

    const receipt = await app.host.receipt(app.scene.tenantId, requestId);
    expect(receipt?.result).toBe("approved");
    expect(receipt?.decisions).toEqual([
      {
        actor: app.scene.member,
        answer: "approve",
        onBehalfOf: app.scene.approver,
      },
    ]);

    // 3. Approver revokes delegation in Settings
    const approverRevokeCtx = await openAuthedPage(
      browser,
      app,
      app.scene.approver,
    );
    try {
      await approverRevokeCtx.page.goto(settingsUrl);
      await approverRevokeCtx.page.locator('[data-settings-category="approvals"]').click();
      const section = approverRevokeCtx.page.locator(
        "[data-approval-delegations-section]",
      );
      const revokeBtn = section.locator("[data-delegation-revoke]").first();
      await expect(revokeBtn).toBeVisible();
      await revokeBtn.click();
      await expect(section).toContainText("Approval delegation revoked.");
      await expect(
        section.locator('[data-delegation-status="revoked"]'),
      ).toHaveCount(1);
    } finally {
      await approverRevokeCtx.close();
    }
  } finally {
    await app.close();
  }
});
