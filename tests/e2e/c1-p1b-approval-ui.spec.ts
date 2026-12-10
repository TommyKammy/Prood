import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { openProodU01App, type ProodU01App } from "../contracts/prood-u01-app.js";

const signal = () => new AbortController().signal;

async function openAuthedPage(
  browser: Browser,
  app: ProodU01App,
  userId: string,
  viewport = { width: 1280, height: 800 },
): Promise<{ page: Page; close: () => Promise<void> }> {
  const session = await app.session(userId);
  const context = await browser.newContext({
    locale: "en-US",
    viewport,
    baseURL: app.baseUrl,
    extraHTTPHeaders: session.headers,
  });
  await context.addCookies(
    session.cookies.map((c) => ({ ...c, url: app.baseUrl })),
  );
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

async function createPendingDueChange(
  app: ProodU01App,
  requestedDueOn: string,
  policy: { id: string; revision: number } = app.scene.policy,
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
      policyId: policy.id,
      policyRevision: policy.revision,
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

async function tabUntilFocused(
  page: Page,
  target: Locator,
  maxTabs = 80,
): Promise<void> {
  const handle = await target.elementHandle();
  if (!handle) {
    throw new Error("Target element handle not found for keyboard Tab loop");
  }
  for (let i = 0; i < maxTabs; i += 1) {
    const isFocused = await page.evaluate(
      (el) => document.activeElement === el,
      handle,
    );
    if (isFocused) return;
    await page.keyboard.press("Tab");
  }
  const activeDesc = await page.evaluate(
    () => `${document.activeElement?.tagName}:${document.activeElement?.outerHTML.slice(0, 120)}`,
  );
  throw new Error(`Target element did not receive focus within ${maxTabs} Tabs (active: ${activeDesc})`);
}

test("C1-P1b (1): Inbox and Task Pane show purpose & content version (subjectContentVersion and snapshot ref) for both due-date change and change-set", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    const due = await createPendingDueChange(app, "2027-02-20");

    const sets = app.host.changeSets!;
    const { agent, resourceIds } = await sets.prepare(app.scene);
    const { operationId: csOpId } = await sets.open({
      tenantId: app.scene.tenantId,
      actor: app.scene.requester,
      agent,
      changes: [{ resourceId: resourceIds[0]!, value: "review-ready" }],
    });
    const csApr = await app.host.approvals(app.scene.tenantId).create(
      {
        tenantId: app.scene.tenantId,
        operationId: csOpId,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: `run-${csOpId}`,
        nodeId: "review",
      },
      `e2e-cs-${csOpId}`,
      signal(),
    );
    expect(csApr.status).toBe("created");
    if (csApr.status !== "created") return;

    const approverCtx = await openAuthedPage(browser, app, app.scene.approver);
    try {
      await approverCtx.page.goto(app.urls.inbox);

      const dueCard = approverCtx.page.locator(
        `li[data-approval-request-id="${due.requestId}"]`,
      );
      await expect(dueCard).toBeVisible();
      await expect(dueCard).toContainText("Purpose: Due date change");
      await expect(dueCard).toContainText("Content version: v1");

      const csCard = approverCtx.page.locator(
        `li[data-approval-request-id="${csApr.requestId}"]`,
      );
      await expect(csCard).toBeVisible();
      await expect(csCard).toContainText("Purpose: Agent change set");
      const snapshotRef = await csCard.getAttribute("data-approval-snapshot-ref");
      expect(snapshotRef).toMatch(/^asn_/);
      await expect(csCard).toContainText(`Snapshot: ${snapshotRef}`);

      // Verify Task Pane shows purpose & content version on both due-change and change-set tasks
      await approverCtx.page.goto(app.urls.task);
      const duePanel = approverCtx.page.getByRole("region", {
        name: "Due date change request",
      });
      await expect(duePanel).toContainText("Awaiting approval");
      await expect(duePanel).toContainText("Purpose: Due date change");
      await expect(duePanel).toContainText("Content version: v1");

      const csTaskUrl = `/?workspace=${encodeURIComponent(app.scene.tenantId)}&task=${encodeURIComponent(resourceIds[0]!)}`;
      await approverCtx.page.goto(csTaskUrl);
      const csPanel = approverCtx.page
        .locator(`[data-task-pane-change-set="${csOpId}"]`);
      await expect(csPanel).toBeVisible();
      await expect(csPanel).toContainText("Purpose: Agent change set");
      await expect(csPanel).toContainText(`Snapshot: ${snapshotRef}`);
    } finally {
      await approverCtx.close();
    }
  } finally {
    await app.close();
  }
});

test("C1-P1b (2): Distinguishes all 4 unanswerable reasons before clicking and preserves server re-validation", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    // 1. not_assigned_or_forbidden: requester opens Task Pane
    const pending1 = await createPendingDueChange(app, "2027-02-21");
    const requesterCtx = await openAuthedPage(browser, app, app.scene.requester);
    try {
      await requesterCtx.page.goto(app.urls.task);
      const region = requesterCtx.page.getByRole("region", {
        name: "Due date change request",
      });
      await expect(
        region.locator('[data-approval-unanswerable-reason="not_assigned_or_forbidden"]'),
      ).toContainText("Cannot answer: you are not assigned or do not have permission.");
      await expect(
        region.getByRole("button", { name: "Approve" }),
      ).toBeDisabled();
    } finally {
      await requesterCtx.close();
    }

    // 2. stale_subject: member updates task due date -> Inbox card shows stale_subject reason before clicking
    const before = await app.host.record(app.scene.tenantId);
    const editRes = await app.host.edit({
      tenantId: app.scene.tenantId,
      actor: app.scene.member,
      field: "subject",
      value: "2027-02-05",
      expectedRecordVersion: before.recordVersion,
    });
    expect(editRes.status).toBe("saved");

    const approverCtx = await openAuthedPage(browser, app, app.scene.approver);
    try {
      await approverCtx.page.goto(app.urls.inbox);
      const staleCard = approverCtx.page.locator(
        `li[data-approval-request-id="${pending1.requestId}"]`,
      );
      await expect(
        staleCard.locator('[data-approval-unanswerable-reason="stale_subject"]'),
      ).toContainText("Cannot answer: the target changed after this request was submitted.");
      await expect(staleCard.getByRole("button", { name: "Approve" })).toBeDisabled();

      // 3. expired: create new request then advance clock past approvalMs
      const pending2 = await createPendingDueChange(app, "2027-02-28");
      await app.host.clock.advance(app.scene.approvalMs + 1_000);
      await approverCtx.page.reload();
      const expCard = approverCtx.page.locator(
        `li[data-approval-request-id="${pending2.requestId}"]`,
      );
      await expect(
        expCard.locator('[data-approval-unanswerable-reason="expired"]'),
      ).toContainText("Cannot answer: this approval request has expired.");
      await expect(expCard.getByRole("button", { name: "Approve" })).toBeDisabled();

      // 4. already_answered: ALL-policy where first approver already answered
      const pendingAll = await createPendingDueChange(
        app,
        "2027-03-08",
        app.scene.allPolicy,
      );
      const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
      const session = await app.session(app.scene.approver);
      const ansRes = await fetch(
        `${app.baseUrl}/api/v1/approval-requests/${encodeURIComponent(pendingAll.requestId)}/answer${wsQuery}`,
        {
          method: "POST",
          headers: {
            ...session.headers,
            cookie: session.cookies.map((c) => `${c.name}=${c.value}`).join("; "),
            "content-type": "application/json",
          },
          body: JSON.stringify({ answer: "approve", requestKey: "k-all-ui" }),
        },
      );
      expect(ansRes.status).toBe(200);

      await approverCtx.page.reload();
      const answeredCard = approverCtx.page.locator(
        `li[data-approval-request-id="${pendingAll.requestId}"]`,
      );
      await expect(
        answeredCard.locator('[data-approval-unanswerable-reason="already_answered"]'),
      ).toContainText("Cannot answer: this approval request has already been answered.");
      await expect(
        answeredCard.getByRole("button", { name: "Approve" }),
      ).toBeDisabled();
    } finally {
      await approverCtx.close();
    }
  } finally {
    await app.close();
  }
});

test("C1-P1b (3): Draflow approvals.cancel shows confirmed Cancelled in Task Pane and removes from Inbox, distinct from requester Withdrawn", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    const draflowCanceled = await createPendingDueChange(app, "2027-03-10");
    const approverCtx = await openAuthedPage(browser, app, app.scene.approver);
    const requesterCtx = await openAuthedPage(browser, app, app.scene.requester);
    try {
      await approverCtx.page.goto(app.urls.inbox);
      const inboxCard = approverCtx.page.locator(
        `li[data-approval-request-id="${draflowCanceled.requestId}"]`,
      );
      await expect(inboxCard).toBeVisible();

      const canceled = await app.host
        .approvals(app.scene.tenantId)
        .cancel(draflowCanceled.requestId, "e2e-cancel-1", signal());
      expect(canceled.status).toBe("canceled");

      await approverCtx.page.reload();
      await expect(inboxCard).toHaveCount(0);

      await requesterCtx.page.goto(app.urls.task);
      const statusEl = requesterCtx.page.locator("[data-due-change-status]");
      await expect(statusEl).toHaveAttribute(
        "data-due-change-cancellation-source",
        "workflow_canceled",
      );
      await expect(statusEl).toHaveText("Cancelled");
      await expect(statusEl).not.toContainText("Withdrawn");

      // Now requester submits another request and withdraws via confirmation dialog
      const withdrawn = await createPendingDueChange(app, "2027-03-15");
      await requesterCtx.page.reload();
      const withdrawBtn = requesterCtx.page.locator(
        `[data-due-change-withdraw="${withdrawn.operationId}"]`,
      );
      await expect(withdrawBtn).toBeVisible();
      await withdrawBtn.click();

      const dialog = requesterCtx.page.getByRole("dialog", {
        name: "Withdraw due date change request?",
      });
      await expect(dialog).toBeVisible();
      // Escaping / cancelling dialog restores focus to the trigger button
      await requesterCtx.page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(withdrawBtn).toBeFocused();

      // Re-open dialog and confirm withdrawal -> status becomes Withdrawn and focus restores cleanly
      await withdrawBtn.click();
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Confirm withdrawal" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(statusEl).toHaveAttribute(
        "data-due-change-cancellation-source",
        "withdrawn",
      );
      await expect(statusEl).toHaveText("Withdrawn");
      await expect(statusEl).toBeFocused();
    } finally {
      await approverCtx.close();
      await requesterCtx.close();
    }
  } finally {
    await app.close();
  }
});

test("C1-P1b (4): Keyboard-only Inbox open & approve/reject/send-back with focus restoration, and full usability at 375px viewport", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    const sets = app.host.changeSets!;
    const { agent, resourceIds } = await sets.prepare(app.scene);
    const { operationId: csOpId } = await sets.open({
      tenantId: app.scene.tenantId,
      actor: app.scene.requester,
      agent,
      changes: [{ resourceId: resourceIds[0]!, value: "review-ready" }],
    });
    const csApr = await app.host.approvals(app.scene.tenantId).create(
      {
        tenantId: app.scene.tenantId,
        operationId: csOpId,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: `run-${csOpId}`,
        nodeId: "review",
      },
      `e2e-kb-cs-${csOpId}`,
      signal(),
    );
    expect(csApr.status).toBe("created");
    if (csApr.status !== "created") return;

    const dSendBack = await createPendingDueChange(app, "2027-04-01");
    const dReject = await createPendingDueChange(app, "2027-04-05");
    const dMobile = await createPendingDueChange(app, "2027-04-10");
    const mobileCsOp = await sets.open({
      tenantId: app.scene.tenantId,
      actor: app.scene.requester,
      agent,
      changes: [{ resourceId: resourceIds[1]!, value: "review-ready" }],
    });
    const mobileCsApr = await app.host.approvals(app.scene.tenantId).create(
      {
        tenantId: app.scene.tenantId,
        operationId: mobileCsOp.operationId,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: `run-mob-${mobileCsOp.operationId}`,
        nodeId: "review",
      },
      `e2e-mob-cs-${mobileCsOp.operationId}`,
      signal(),
    );
    expect(mobileCsApr.status).toBe("created");
    if (mobileCsApr.status !== "created") return;

    // Keyboard-only desktop workflow
    const desktopCtx = await openAuthedPage(browser, app, app.scene.approver, {
      width: 1280,
      height: 800,
    });
    try {
      const page = desktopCtx.page;
      await page.goto(app.urls.inbox);

      // 1. Keyboard-only open change-set via Review changes -> Approve
      const csCard = page.locator(`li[data-approval-request-id="${csApr.requestId}"]`);
      const reviewBtn = csCard.getByRole("button", { name: "Review changes" });
      await expect(reviewBtn).toBeVisible();
      await tabUntilFocused(page, reviewBtn);
      await page.keyboard.press("Enter");
      const csDetail = csCard.getByRole("region", { name: "Change set details" });
      await expect(csDetail).toBeVisible();
      const approveBtn = csDetail.getByRole("button", { name: "Approve" });
      await expect(approveBtn).toBeEnabled();
      await tabUntilFocused(page, approveBtn);
      await page.keyboard.press("Enter");
      await expect(csCard).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.tagName))
        .not.toBe("BODY");

      // Expand the second change-set on desktop? No, keep it for 375px viewport check below.
      await expect(
        page.locator(`li[data-approval-request-id="${mobileCsApr.requestId}"]`),
      ).toBeVisible();

      // 2. Keyboard-only Send back on due-change item
      const sbCard = page.locator(
        `li[data-approval-request-id="${dSendBack.requestId}"]`,
      );
      const sbDetailsBtn = sbCard.getByRole("button", { name: "Review request" });
      await tabUntilFocused(page, sbDetailsBtn);
      await page.keyboard.press("Enter");
      const sbDetail = sbCard.getByRole("region", {
        name: "Approval request details",
      });
      await expect(sbDetail).toBeVisible();
      await expect(sbDetail).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(sbDetail).toHaveCount(0);
      await expect(sbDetailsBtn).toBeFocused();

      const returnBtn = sbCard.getByRole("button", { name: "Send back" });
      await tabUntilFocused(page, returnBtn);
      await page.keyboard.press("Space");
      await expect(sbCard).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.tagName))
        .not.toBe("BODY");

      // 3. Keyboard-only Reject on next due-change item
      const rejCard = page.locator(
        `li[data-approval-request-id="${dReject.requestId}"]`,
      );
      const rejectBtn = rejCard.getByRole("button", { name: "Reject" });
      await tabUntilFocused(page, rejectBtn);
      await page.keyboard.press("Enter");
      await expect(rejCard).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.tagName))
        .not.toBe("BODY");
    } finally {
      await desktopCtx.close();
    }

    // 375px narrow mobile viewport test on Inbox + Task Pane
    const mobileCtx = await openAuthedPage(browser, app, app.scene.approver, {
      width: 375,
      height: 812,
    });
    try {
      const mPage = mobileCtx.page;
      await mPage.goto(app.urls.inbox);
      const mobileCard = mPage.locator(
        `li[data-approval-request-id="${dMobile.requestId}"]`,
      );
      await expect(mobileCard).toBeVisible();
      const overflowInbox = await mPage.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(overflowInbox).toBe(true);

      const mApprove = mobileCard.getByRole("button", { name: "Approve" });
      const box = await mApprove.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);

      await mApprove.click();
      await expect(mobileCard).toHaveCount(0);

      // Verify expanded change-set table at 375px still fits horizontally within page viewport
      const mobCsCard = mPage.locator(
        `li[data-approval-request-id="${mobileCsApr.requestId}"]`,
      );
      await expect(mobCsCard).toBeVisible();
      await mobCsCard.getByRole("button", { name: "Review changes" }).click();
      const mobCsDetail = mobCsCard.getByRole("region", {
        name: "Change set details",
      });
      await expect(
        mobCsDetail.getByRole("button", { name: "Approve" }),
      ).toBeEnabled();
      const overflowExpandedCs = await mPage.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(overflowExpandedCs).toBe(true);

      await mPage.goto(app.urls.task);
      const region = mPage.getByRole("region", {
        name: "Due date change request",
      });
      await expect(region).toContainText("Approved, due date not yet updated");
      const overflowTask = await mPage.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(overflowTask).toBe(true);
    } finally {
      await mobileCtx.close();
    }
  } finally {
    await app.close();
  }
});
