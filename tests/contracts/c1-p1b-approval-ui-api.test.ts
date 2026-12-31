import { approvalTargets, guardRejectedWrite } from "./rejected-write.js";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ApprovalRequestDetailResponse,
  DbDriverKind,
  DueChangeRequestResponse,
  ListApprovalRequestsResponse,
  ListDueChangeRequestsResponse,
} from "@prood/contracts";
import { openProodU01App, type ProodU01App } from "./prood-u01-app.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];
const signal = () => new AbortController().signal;

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function openApp(): Promise<ProodU01App> {
  const app = await openProodU01App({ driver: targetDb });
  cleanups.push(() => app.close());
  return app;
}

async function authedFetch(
  app: ProodU01App,
  userId: string,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const { cookies, headers = {} } = await app.session(userId);
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  return fetch(`${app.baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...headers,
      cookie: cookieHeader,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function openDueChange(
  app: ProodU01App,
  requestedDueOn: string,
  policy: { id: string; revision: number } = app.scene.policy,
): Promise<{ operationId: string; requestId: string }> {
  const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
  const res = await authedFetch(
    app,
    app.scene.requester,
    `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
    { method: "POST", body: { requestedDueOn } },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as DueChangeRequestResponse;
  const created = await app.host.approvals(app.scene.tenantId).create(
    {
      tenantId: app.scene.tenantId,
      operationId: body.request.operationId,
      approvalStepId: app.scene.approvalStepId,
      occurrence: 1,
      policyId: policy.id,
      policyRevision: policy.revision,
      runId: `run-${body.request.operationId}`,
      nodeId: "approval",
    },
    `c1p1b:${body.request.operationId}`,
    signal(),
  );
  if (created.status !== "created") {
    throw new Error(`Unexpected create outcome: ${created.status}`);
  }
  return {
    operationId: body.request.operationId,
    requestId: created.requestId,
  };
}

describe(`C1-P1b Approval UI API contracts (${targetDb})`, () => {
  it("exposes purpose and content version (subjectContentVersion & snapshot ref) for due-date changes and change-sets in Inbox and Task Pane APIs", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;

    const due = await openDueChange(app, "2027-02-20");

    const sets = app.host.changeSets!;
    const { agent, resourceIds } = await sets.prepare(app.scene);
    const { operationId: csOpId } = await sets.open({
      tenantId: app.scene.tenantId,
      actor: app.scene.requester,
      agent,
      changes: [{ resourceId: resourceIds[0]!, value: "in-progress" }],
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
      `c1p1b:${csOpId}`,
      signal(),
    );
    expect(csApr.status).toBe("created");
    if (csApr.status !== "created") return;

    const inboxRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests${wsQuery}`,
    );
    expect(inboxRes.status).toBe(200);
    const inboxJson = (await inboxRes.json()) as ListApprovalRequestsResponse;

    const dueInbox = inboxJson.items.find(
      (item) => item.requestId === due.requestId,
    );
    expect(dueInbox).toMatchObject({
      operationType: "task.dueChange",
      subjectContentVersion: 1,
      canAnswer: true,
      unanswerableReason: null,
    });
    expect(typeof dueInbox?.purpose).toBe("string");

    const csInbox = inboxJson.items.find(
      (item) => item.requestId === csApr.requestId,
    );
    expect(csInbox).toMatchObject({
      operationType: "agent.taskChangeSet",
      canAnswer: true,
      unanswerableReason: null,
    });
    expect(csInbox?.immutableSnapshotRef).toMatch(/^asn_/);
    expect(typeof csInbox?.purpose).toBe("string");

    // Task Pane API exposes due-date change version on taskRef and change-set snapshot ref on target task
    const dueTaskRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
    );
    expect(dueTaskRes.status).toBe(200);
    const dueTaskJson = (await dueTaskRes.json()) as ListDueChangeRequestsResponse;
    expect(dueTaskJson.items[0]).toMatchObject({
      operationId: due.operationId,
      operationType: "task.dueChange",
      subjectContentVersion: 1,
      canAnswer: true,
      unanswerableReason: null,
    });

    const csTaskRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/tasks/${encodeURIComponent(resourceIds[0]!)}/due-change-requests${wsQuery}`,
    );
    expect(csTaskRes.status).toBe(200);
    const csTaskJson = (await csTaskRes.json()) as ListDueChangeRequestsResponse;
    expect(csTaskJson.changeSets?.[0]).toMatchObject({
      operationId: csOpId,
      operationType: "agent.taskChangeSet",
      immutableSnapshotRef: csInbox?.immutableSnapshotRef,
      subjectContentVersion: 1,
      canAnswer: true,
      unanswerableReason: null,
    });

    // Detail endpoint includes purpose, subjectContentVersion, and answerability
    const detailRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(csApr.requestId)}${wsQuery}`,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as ApprovalRequestDetailResponse;
    expect(detailJson.approval.canAnswer).toBe(true);
    expect(detailJson.approval.unanswerableReason).toBeNull();
    expect(detailJson.approval.immutableSnapshotRef).toBe(
      csInbox?.immutableSnapshotRef,
    );
  });

  it("distinguishes all four pre-action unanswerable reasons and keeps server-side re-validation", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const { admin } = await app.host.reassignment!.prepare(app.scene);

    // 1. not_assigned_or_forbidden: requester / unassigned admin on pending request
    const { requestId: r1 } = await openDueChange(app, "2027-02-22");
    const reqTaskRes = await authedFetch(
      app,
      app.scene.requester,
      `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
    );
    expect(reqTaskRes.status).toBe(200);
    expect(
      ((await reqTaskRes.json()) as ListDueChangeRequestsResponse).items[0],
    ).toMatchObject({
      canAnswer: false,
      unanswerableReason: "not_assigned_or_forbidden",
    });

    const adminWsInboxRes = await authedFetch(
      app,
      admin,
      `/api/v1/approval-requests${wsQuery}&scope=workspace`,
    );
    expect(adminWsInboxRes.status).toBe(200);
    const adminWsItem = (
      (await adminWsInboxRes.json()) as ListApprovalRequestsResponse
    ).items.find((entry) => entry.requestId === r1);
    expect(adminWsItem).toMatchObject({
      canAnswer: false,
      unanswerableReason: "not_assigned_or_forbidden",
    });

    // Server still refuses non-assignee & unassigned admin with 403
    expect(
      (
        await authedFetch(
          app,
          admin,
          `/api/v1/approval-requests/${encodeURIComponent(r1)}/answer${wsQuery}`,
          { method: "POST", body: { answer: "approve", requestKey: "k-admin" } },
        )
      ).status,
    ).toBe(403);

    // 2. stale_subject: task due date modified after request
    const beforeRecord = await app.host.record(app.scene.tenantId);
    const edited = await app.host.edit({
      tenantId: app.scene.tenantId,
      actor: app.scene.member,
      field: "subject",
      value: "2027-02-05",
      expectedRecordVersion: beforeRecord.recordVersion,
    });
    expect(edited.status).toBe("saved");

    const staleInboxRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests${wsQuery}`,
    );
    const staleItem = (
      (await staleInboxRes.json()) as ListApprovalRequestsResponse
    ).items.find((entry) => entry.requestId === r1);
    expect(staleItem).toMatchObject({
      canAnswer: false,
      unanswerableReason: "stale_subject",
    });
    const verifyStaleAnswer = await guardRejectedWrite(app.db, approvalTargets);
    const staleAnswerRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(r1)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "k-stale" } },
    );
    expect(staleAnswerRes.status).toBe(409);
    await verifyStaleAnswer();
    expect(await staleAnswerRes.json()).toMatchObject({ error: { code: "VERSION_CONFLICT" } });

    // 3. expired: clock reaches dueAtMs (even before background sweep runs)
    const { requestId: r2 } = await openDueChange(app, "2027-02-28");
    await app.host.clock.advance(app.scene.approvalMs + 1_000);
    const expInboxRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests${wsQuery}`,
    );
    const expItem = (
      (await expInboxRes.json()) as ListApprovalRequestsResponse
    ).items.find((entry) => entry.requestId === r2);
    expect(expItem).toMatchObject({
      canAnswer: false,
      unanswerableReason: "expired",
    });
    const expAnswerRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(r2)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "k-exp" } },
    );
    expect(expAnswerRes.status).toBe(200);
    expect(await expAnswerRes.json()).toMatchObject({
      status: "closed",
      result: "expired",
    });

    // 4. already_answered: ALL-policy where slot is answered while second approver is pending
    const { requestId: r3 } = await openDueChange(
      app,
      "2027-03-04",
      app.scene.allPolicy,
    );
    const answerOnce = () => authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(r3)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "k-all-1" } },
    );
    const answers = await Promise.all([answerOnce(), answerOnce()]);
    for (const response of answers) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "recorded" });
    }
    const rows = await app.db.kysely.selectFrom("task_approval_answers")
      .select(["actor_user_id", "request_key"])
      .where("approval_id", "=", r3).execute();
    expect(rows).toEqual([{ actor_user_id: app.scene.approver, request_key: "k-all-1" }]);

    const answeredInboxRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests${wsQuery}`,
    );
    const answeredItem = (
      (await answeredInboxRes.json()) as ListApprovalRequestsResponse
    ).items.find((entry) => entry.requestId === r3);
    expect(answeredItem).toMatchObject({
      canAnswer: false,
      unanswerableReason: "already_answered",
    });
    const verifyRepeatAnswer = await guardRejectedWrite(app.db, approvalTargets);
    const repeatAns = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(r3)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "k-all-2" } },
    );
    expect(repeatAns.status).toBe(409);
    await verifyRepeatAnswer();

    // 4b. already_answered via delegation under ALL-policy: delegate answers for secondApprover -> both see already_answered
    const nowMs = app.host.clock.now();
    const delegatedRes = await app.host.delegation!.delegate({
      tenantId: app.scene.tenantId,
      from: app.scene.secondApprover,
      to: app.scene.member,
      startsAt: nowMs - 60_000,
      endsAt: nowMs + 86_400_000,
      requestKey: "dlg-all-1",
    });
    expect(delegatedRes.status).toBe("delegated");
    const { requestId: r4 } = await openDueChange(
      app,
      "2027-03-09",
      app.scene.allPolicy,
    );
    const dlgAns = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(r4)}/answer${wsQuery}`,
      {
        method: "POST",
        body: {
          answer: "approve",
          onBehalfOfUserId: app.scene.secondApprover,
          requestKey: "k-dlg-1",
        },
      },
    );
    expect(dlgAns.status).toBe(200);
    expect(await dlgAns.json()).toMatchObject({ status: "recorded" });

    for (const actorId of [app.scene.member, app.scene.secondApprover]) {
      const listJson = (
        await (
          await authedFetch(
            app,
            actorId,
            `/api/v1/approval-requests${wsQuery}`,
          )
        ).json()
      ) as ListApprovalRequestsResponse;
      const entry = listJson.items.find((item) => item.requestId === r4);
      expect(entry).toMatchObject({
        canAnswer: false,
        unanswerableReason: "already_answered",
      });
    }
    const verifyDelegatedAnswer = await guardRejectedWrite(app.db, approvalTargets);
    const repeatSlotAns = await authedFetch(
      app,
      app.scene.secondApprover,
      `/api/v1/approval-requests/${encodeURIComponent(r4)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "k-dlg-2" } },
    );
    expect(repeatSlotAns.status).toBe(409);
    await verifyDelegatedAnswer();
  });

  it("distinguishes Draflow approvals.cancel (workflow_canceled) from requester withdrawal (withdrawn) and removes canceled requests from Inbox", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;

    const op1 = await openDueChange(app, "2027-03-15");
    const cancelRes = await app.host
      .approvals(app.scene.tenantId)
      .cancel(op1.requestId, "draflow-cancel-op1", signal());
    expect(cancelRes.status).toBe("canceled");

    const inboxAfterCancel = (
      await (
        await authedFetch(
          app,
          app.scene.approver,
          `/api/v1/approval-requests${wsQuery}`,
        )
      ).json()
    ) as ListApprovalRequestsResponse;
    expect(
      inboxAfterCancel.items.some((i) => i.requestId === op1.requestId),
    ).toBe(false);

    const taskList1 = (
      await (
        await authedFetch(
          app,
          app.scene.requester,
          `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
        )
      ).json()
    ) as ListDueChangeRequestsResponse;
    expect(taskList1.items[0]).toMatchObject({
      operationId: op1.operationId,
      status: "canceled",
      cancellationSource: "workflow_canceled",
    });

    const op2 = await openDueChange(app, "2027-03-20");
    const withdraw = () => authedFetch(
      app,
      app.scene.requester,
      `/api/v1/due-change-requests/${encodeURIComponent(op2.operationId)}/withdraw${wsQuery}`,
      { method: "POST", body: { idempotencyKey: "req-withdraw-op2" } },
    );
    const [withdrawRes, replay] = await Promise.all([withdraw(), withdraw()]);
    expect(replay.status).toBe(200);
    expect(withdrawRes.status).toBe(200);
    const withdrawnBody = (await withdrawRes.json()) as DueChangeRequestResponse;
    expect(await replay.json()).toEqual(withdrawnBody);
    expect(withdrawnBody.request).toMatchObject({
      operationId: op2.operationId,
      status: "canceled",
      cancellationSource: "withdrawn",
    });
  });

  it("blocks a second ALL vote in Task Pane, detail and HTTP while preserving the other assignee’s vote", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const nowMs = app.host.clock.now();

    const dlg1 = await app.host.delegation!.delegate({
      tenantId: app.scene.tenantId,
      from: app.scene.approver,
      to: app.scene.member,
      startsAt: nowMs - 60_000,
      endsAt: nowMs + 86_400_000,
      requestKey: "dlg-dual-1",
    });
    expect(dlg1.status).toBe("delegated");
    const dlg2 = await app.host.delegation!.delegate({
      tenantId: app.scene.tenantId,
      from: app.scene.secondApprover,
      to: app.scene.member,
      startsAt: nowMs - 60_000,
      endsAt: nowMs + 86_400_000,
      requestKey: "dlg-dual-2",
    });
    expect(dlg2.status).toBe("delegated");

    const { operationId, requestId } = await openDueChange(
      app,
      "2027-04-01",
      app.scene.allPolicy,
    );

    const firstAns = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      {
        method: "POST",
        body: {
          answer: "approve",
          onBehalfOfUserId: app.scene.approver,
          requestKey: "k-dual-1",
        },
      },
    );
    expect(firstAns.status).toBe(200);
    expect(await firstAns.json()).toMatchObject({ status: "recorded" });

    const taskPaneRes = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
    );
    expect(taskPaneRes.status).toBe(200);
    const taskPaneJson = (await taskPaneRes.json()) as ListDueChangeRequestsResponse;
    const dueReq = taskPaneJson.items.find((item) => item.operationId === operationId);
    expect(dueReq).toMatchObject({
      operationId,
      approvalRequestId: requestId,
      canAnswer: false,
      unanswerableReason: "already_answered",
      onBehalfOfUserId: app.scene.secondApprover,
    });

    const detailRes = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}${wsQuery}`,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as ApprovalRequestDetailResponse;
    expect(detailJson.approval).toMatchObject({
      requestId,
      canAnswer: false,
      unanswerableReason: "already_answered",
    });

    const secondAns = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      {
        method: "POST",
        body: {
          answer: "approve",
          onBehalfOfUserId: app.scene.secondApprover,
          requestKey: "k-dual-2",
        },
      },
    );
    expect(secondAns.status).toBe(403);
    expect(await app.host.receipt(app.scene.tenantId, requestId)).toBeUndefined();
    const distinct = await authedFetch(
      app,
      app.scene.secondApprover,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "k-distinct" } },
    );
    expect(distinct.status).toBe(200);
    expect(await distinct.json()).toMatchObject({
      status: "accepted",
      result: "approved",
    });
  });
});
