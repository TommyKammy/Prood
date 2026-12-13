import { expect, test } from "@playwright/test";
import type { ApprovalSnapshotResponse, ChangeSetRequestResponse } from "@prood/contracts";
import { openProodU01App } from "../contracts/prood-u01-app.js";

const signal = () => new AbortController().signal;

test("U-02: approver opens an agent change set in Inbox, inspects per-task before/after table & snapshot ref, and approves or rejects", async ({
  browser,
}) => {
  const driver = process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
  const app = await openProodU01App({ driver });
  try {
    const sets = app.host.changeSets!;
    const { agent, resourceIds } = await sets.prepare(app.scene);
    const { operationId } = await sets.open({
      tenantId: app.scene.tenantId,
      actor: app.scene.requester,
      agent,
      changes: [
        { resourceId: resourceIds[0]!, value: "review-ready" },
        { resourceId: resourceIds[1]!, value: "in-progress" },
      ],
    });

    const created = await app.host.approvals(app.scene.tenantId).create(
      {
        tenantId: app.scene.tenantId,
        operationId,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: "run-u02-approve",
        nodeId: "review",
      },
      `u02:${operationId}`,
      signal(),
    );
    expect(created.status).toBe("created");
    if (created.status !== "created") return;

    const approverSession = await app.session(app.scene.approver);
    const context = await browser.newContext({
      locale: "en-US",
      baseURL: app.baseUrl,
      extraHTTPHeaders: approverSession.headers,
    });
    await context.addCookies(
      approverSession.cookies.map((c) => ({ ...c, url: app.baseUrl })),
    );
    const page = await context.newPage();

    const unread = new URL(app.urls.inbox, app.baseUrl);
    unread.searchParams.set("inboxFilter", "unread");
    await page.goto(unread.href);
    await expect(page.locator('[data-inbox-filter="unread"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-inbox-approval-requests]")).toHaveCount(0);
    await page.getByRole("button", { name: "View approvals" }).click();
    await expect(page.locator('[data-inbox-filter="approvals"]')).toBeFocused();
    await expect(page.locator("[data-inbox-item]")).toHaveCount(0);
    const listItem = page.locator(
      `li[data-approval-request-id="${created.requestId}"]`,
    );
    await expect(listItem).toBeVisible();
    await expect(listItem).toContainText("Agent change set (2 tasks)");
    await expect(listItem).toContainText(agent);

    await listItem.getByRole("button", { name: "Review changes" }).click();
    const detailRegion = listItem.getByRole("region", {
      name: "Change set details",
    });
    await expect(detailRegion).toBeVisible();

    const snapshotRef = await detailRegion.getAttribute(
      "data-change-set-snapshot-ref",
    );
    expect(snapshotRef).toMatch(/^asn_/);
    await expect(detailRegion).toContainText(snapshotRef!);

    const table = detailRegion.getByRole("table", {
      name: "Proposed task changes",
    });
    await expect(table).toContainText("ChangeSet Task 1");
    await expect(table).toContainText("review-ready");
    await expect(table).toContainText("ChangeSet Task 2");
    await expect(table).toContainText("in-progress");

    await detailRegion.getByRole("button", { name: "Approve" }).click();
    await expect(listItem).toHaveCount(0);

    // Receipt links to the immutable snapshot ref
    const receipt = await app.host.receipt(app.scene.tenantId, created.requestId);
    expect(receipt?.result).toBe("approved");
    expect(
      (receipt as { immutableSnapshotRef?: string } | undefined)
        ?.immutableSnapshotRef,
    ).toBe(snapshotRef);

    // Apply via host command port and inspect immutable snapshot & change-set HTTP API
    const cmdOutcome = await app.host
      .commands!.port(app.scene.tenantId)
      .execute(
        {
          type: "apply",
          commandId: "e2e-apply-u02",
          operationId,
          input: {},
        },
        signal(),
      );
    expect(cmdOutcome.status).toBe("succeeded");

    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const cookieHeader = approverSession.cookies
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
    const snapRes = await fetch(
      `${app.baseUrl}/api/v1/approval-snapshots/${encodeURIComponent(snapshotRef!)}${wsQuery}`,
      { headers: { cookie: cookieHeader } },
    );
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as ApprovalSnapshotResponse;
    expect(snapJson.snapshot.payload.changes).toHaveLength(2);
    expect(snapJson.snapshot.payload.changes[0]?.fields[0]).toMatchObject({
      field: "status",
      before: "open",
      after: "review-ready",
    });

    // Reject path in Inbox UI
    const secondOp = await sets.open({
      tenantId: app.scene.tenantId,
      actor: app.scene.requester,
      agent,
      changes: [{ resourceId: resourceIds[2]!, value: "cancelled" }],
    });
    const secondApr = await app.host.approvals(app.scene.tenantId).create(
      {
        tenantId: app.scene.tenantId,
        operationId: secondOp.operationId,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: "run-u02-reject",
        nodeId: "review",
      },
      `u02:${secondOp.operationId}`,
      signal(),
    );
    expect(secondApr.status).toBe("created");
    if (secondApr.status !== "created") return;

    await page.reload();
    const secondItem = page.locator(
      `li[data-approval-request-id="${secondApr.requestId}"]`,
    );
    await expect(secondItem).toBeVisible();
    await secondItem.getByRole("button", { name: "Review changes" }).click();
    await secondItem.getByRole("button", { name: "Reject" }).click();
    await expect(secondItem).toHaveCount(0);

    const csRes = await fetch(
      `${app.baseUrl}/api/v1/change-set-requests/${encodeURIComponent(secondOp.operationId)}${wsQuery}`,
      { headers: { cookie: cookieHeader } },
    );
    expect(csRes.status).toBe(200);
    const csJson = (await csRes.json()) as ChangeSetRequestResponse;
    expect(csJson.request.status).toBe("rejected");

    await context.close();
  } finally {
    await app.close();
  }
});
