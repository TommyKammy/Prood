import { afterEach, describe, expect, it } from "vitest";
import type {
  AnswerApprovalRequestResponse,
  ApprovalRequestDetailResponse,
  CreateApprovalDelegationResponse,
  DbDriverKind,
  DueChangeRequestResponse,
  ListApprovalDelegationsResponse,
  ListApprovalRequestsResponse,
  ListDueChangeRequestsResponse,
  ReassignApprovalRequestResponse,
  RevokeApprovalDelegationResponse,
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

async function openDueChangeWithApproval(
  app: ProodU01App,
  requestedDueOn: string,
  policy: { id: string; revision: number } = app.scene.policy,
): Promise<{ operationId: string; requestId: string }> {
  const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
  const res = await authedFetch(
    app,
    app.scene.requester,
    `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
    {
      method: "POST",
      body: { requestedDueOn },
    },
  );
  expect(res.status).toBe(201);
  const createdOp = (await res.json()) as DueChangeRequestResponse;
  const createdApproval = await app.host.approvals(app.scene.tenantId).create(
    {
      tenantId: app.scene.tenantId,
      operationId: createdOp.request.operationId,
      approvalStepId: app.scene.approvalStepId,
      occurrence: 1,
      policyId: policy.id,
      policyRevision: policy.revision,
      runId: `run-${createdOp.request.operationId}`,
      nodeId: "approve",
    },
    `create-${createdOp.request.operationId}`,
    signal(),
  );
  expect(createdApproval.status).toBe("created");
  return {
    operationId: createdOp.request.operationId,
    requestId:
      createdApproval.status === "created" ? createdApproval.requestId : "",
  };
}

describe(`H2-P1 user-facing REST API contracts (${targetDb})`, () => {
  it("handles send-back answer over HTTP, surfaces decisionReason=returned on due-change & detail, and supports resubmission", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const { operationId, requestId } = await openDueChangeWithApproval(
      app,
      "2027-02-20",
    );

    const ansRes = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      {
        method: "POST",
        headers: { "Idempotency-Key": "http-return-1" },
        body: { answer: "return" },
      },
    );
    expect(ansRes.status).toBe(200);
    const ansBody = (await ansRes.json()) as AnswerApprovalRequestResponse;
    expect(ansBody.status).toBe("accepted");
    expect(ansBody.result).toBe("rejected");
    expect(ansBody.reason).toBe("returned");
    expect(ansBody.replayed).toBe(false);

    // Detail endpoint exposes decisionReason: "returned"
    const detailRes = await authedFetch(
      app,
      app.scene.requester,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}${wsQuery}`,
    );
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as ApprovalRequestDetailResponse;
    expect(detailBody.approval.status).toBe("rejected");
    expect(detailBody.approval.decisionReason).toBe("returned");
    expect(detailBody.approval.receipt?.reason).toBe("returned");

    // Due-change list surfaces decisionReason: "returned" while keeping status: "rejected"
    const dueListRes = await authedFetch(
      app,
      app.scene.requester,
      `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
    );
    expect(dueListRes.status).toBe(200);
    const dueList = (await dueListRes.json()) as ListDueChangeRequestsResponse;
    expect(dueList.items[0]?.operationId).toBe(operationId);
    expect(dueList.items[0]?.status).toBe("rejected");
    expect(dueList.items[0]?.decisionReason).toBe("returned");

    // Requester resubmits as a brand-new operation
    const resubmitRes = await authedFetch(
      app,
      app.scene.requester,
      `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`,
      {
        method: "POST",
        body: { requestedDueOn: "2027-02-25" },
      },
    );
    expect(resubmitRes.status).toBe(201);
    const resubmitted = (await resubmitRes.json()) as DueChangeRequestResponse;
    expect(resubmitted.request.operationId).not.toBe(operationId);
    expect(resubmitted.request.requestedDueOn).toBe("2027-02-25");
  });

  it("records each denied approval action with only its validated targets and keeps HTTP errors stable", async () => {
    const app = await openApp();
    const { tenantId, member, requester, approver, secondApprover, foreign } = app.scene;
    const { admin } = await app.host.reassignment!.prepare(app.scene);
    const { requestId, operationId } = await openDueChangeWithApproval(app, "2027-02-22");
    const db = app.db.kysely;
    const query = `?workspaceId=${tenantId}`;
    const root = "/api/v1/approval-requests";
    const marker = "private-audit-marker";
    const state = async () => ({
      approvals: await db.selectFrom("task_approvals").selectAll().orderBy("id").execute(),
      assignees: await db.selectFrom("task_approval_assignees").selectAll().orderBy("user_id").execute(),
      answers: await db.selectFrom("task_approval_answers").selectAll().execute(),
      delegations: await db.selectFrom("approval_delegations").selectAll().orderBy("id").execute(),
      moves: await db.selectFrom("task_approval_reassignments").selectAll().execute(),
      operations: await db.selectFrom("approval_operations").selectAll().orderBy("id").execute(),
      deliveries: await db.selectFrom("workflow_deliveries").select("event_id").orderBy("event_id").execute(),
    });
    const before = await state();
    const denials = () => db.selectFrom("outbox_events").selectAll().where("outcome", "=", "denied").execute();
    const seen = new Set((await denials()).map(e => e.event_id));
    async function check(actor: string, path: string, action: string, reason: string,
      target: string | null, ids: Record<string, string>, status: number, body?: Record<string, string>, key?: string) {
      const label = action + "/" + reason;
      const response = await authedFetch(app, actor, path, body ? { method: "POST", body } : {});
      expect(response.status, label).toBe(status);
      const code = status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : "VALIDATION_ERROR";
      const messageKey = key ?? (status === 403 ? "error.forbidden" : "error.notFound");
      expect(await response.json(), label).toEqual({ contractVersion: 1, error: { code, messageKey } });
      const rows = (await denials()).filter(e => !seen.has(e.event_id));
      expect(rows, label).toHaveLength(1);
      const event = rows[0]!;
      seen.add(event.event_id);
      expect(event, label).toMatchObject({
        workspace_id: tenantId, actor_user_id: actor, action, event_type: action + ".denied",
        reason_code: reason, target_id: target,
      });
      expect(JSON.parse(event.payload_json), label).toEqual({
        schemaVersion: 1, workspaceId: tenantId, actorUserId: actor, ...ids,
      });
      expect(JSON.stringify(event)).not.toContain(marker);
    }

    // Neither filtering nor a missing or unrelated operation is an authorization refusal.
    expect((await authedFetch(app, member, root + query)).status).toBe(200);
    for (const id of [operationId, "missing-operation"]) {
      const absent = await authedFetch(app, member, "/api/v1/change-set-requests/" + id + query);
      expect(absent.status).toBe(404);
      expect(await absent.json()).toEqual({
        contractVersion: 1, error: { code: "NOT_FOUND", messageKey: "error.notFound" },
      });
    }
    expect(await denials()).toHaveLength(seen.size);
    await check(member, root + query + "&scope=workspace", "approval.list", "FORBIDDEN", tenantId, {}, 403);
    for (const [path, action] of [
      [root, "approval.list"], ["/api/v1/approval-delegations", "approval.delegation.list"],
      ["/api/v1/change-set-requests", "changeSet.list"],
    ] as const) {
      await check(foreign.user, path + query, action, "FORBIDDEN", tenantId, {}, 404);
    }
    await check(foreign.user, "/api/v1/change-set-requests/" + operationId + query,
      "changeSet.read", "FORBIDDEN", operationId, { operationId }, 404);
    await check(foreign.user, root + "/" + requestId + query,
      "approval.read", "FORBIDDEN", requestId, { requestId }, 404);

    await check(foreign.user, root + "/" + marker + query,
      "approval.read", "FORBIDDEN", null, {}, 404);
    const now = app.host.clock.now();
    const period = {
      startsAt: new Date(now - 60_000).toISOString(),
      endsAt: new Date(now + 3_600_000).toISOString(),
    };
    const grant = "/api/v1/approval-delegations" + query;
    await check(foreign.user, grant, "approval.delegate", "FORBIDDEN", member,
      { toUserId: member }, 403, { ...period, toUserId: member });
    await check(approver, grant, "approval.delegate", "INVALID_TARGET", foreign.user,
      { toUserId: foreign.user }, 400, { ...period, toUserId: foreign.user }, "settings.delegations.error.invalidTarget");

    for (const [actor, principal, reason] of [
      [member, member, "INVALID_DELEGATION"], [approver, member, "CO_ASSIGNEE_DELEGATE"],
      [member, secondApprover, "NOT_ASSIGNED"], [member, approver, "NO_ACTIVE_DELEGATION"],
      [requester, approver, "SELF_APPROVAL"], [foreign.user, approver, "FORBIDDEN"],
    ] as const) {
      await check(actor, root + "/" + requestId + "/answer" + query, "approval.answer", reason,
        requestId, { requestId, onBehalfOfUserId: principal }, 403,
        { answer: "approve", onBehalfOfUserId: principal, requestKey: marker + reason });
    }
    for (const [actor, fromUserId, toUserId, reason, suffix] of [
      [member, approver, member, "FORBIDDEN", ""],
      [admin, secondApprover, member, "NOT_ASSIGNED", "notAssigned"],
      [admin, approver, requester, "SELF_APPROVAL", "selfApproval"],
      [admin, approver, foreign.user, "INVALID_TARGET", "invalidTarget"],
    ] as const) {
      await check(actor, root + "/" + requestId + "/reassign" + query, "approval.reassign", reason,
        requestId, { requestId, fromUserId, toUserId }, suffix ? 400 : 403,
        { fromUserId, toUserId, reason: marker, requestKey: marker + reason },
        suffix ? "workbench.inbox.reassignError." + suffix : undefined);
    }
    expect(await state()).toEqual(before);
  });

  it("enforces admin-only scope=workspace listing and reassignment HTTP contract with idempotency and refusal codes", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const { admin } = await app.host.reassignment!.prepare(app.scene);
    const { requestId } = await openDueChangeWithApproval(app, "2027-02-22");

    // Invalid scope -> 400
    const badScope = await authedFetch(
      app,
      admin,
      `/api/v1/approval-requests${wsQuery}&scope=invalid`,
    );
    expect(badScope.status).toBe(400);

    // Non-admin scope=workspace -> 403
    const memberScope = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests${wsQuery}&scope=workspace`,
    );
    expect(memberScope.status).toBe(403);

    // Admin scope=workspace lists pending approval with assignee summaries
    const adminScope = await authedFetch(
      app,
      admin,
      `/api/v1/approval-requests${wsQuery}&scope=workspace`,
    );
    expect(adminScope.status).toBe(200);
    const adminList = (await adminScope.json()) as ListApprovalRequestsResponse;
    const item = adminList.items.find((i) => i.requestId === requestId);
    expect(item).toBeDefined();
    expect(item?.assignees).toHaveLength(1);
    expect(item?.assignees?.[0]).toMatchObject({
      userId: app.scene.approver,
      answered: false,
    });

    const reassignPath = `/api/v1/approval-requests/${encodeURIComponent(requestId)}/reassign${wsQuery}`;

    // Unauthenticated -> 401
    expect(
      (
        await fetch(`${app.baseUrl}${reassignPath}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            fromUserId: app.scene.approver,
            toUserId: app.scene.member,
            reason: "OOO",
          }),
        })
      ).status,
    ).toBe(401);

    // Non-admin -> 403
    expect(
      (
        await authedFetch(app, app.scene.member, reassignPath, {
          method: "POST",
          body: {
            fromUserId: app.scene.approver,
            toUserId: app.scene.member,
            reason: "OOO",
          },
        })
      ).status,
    ).toBe(403);

    // Self-approval / already-assigned / foreign target -> 400
    expect(
      (
        await authedFetch(app, admin, reassignPath, {
          method: "POST",
          body: {
            fromUserId: app.scene.approver,
            toUserId: app.scene.requester,
            reason: "OOO",
          },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedFetch(app, admin, reassignPath, {
          method: "POST",
          body: {
            fromUserId: app.scene.approver,
            toUserId: app.scene.approver,
            reason: "OOO",
          },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedFetch(app, admin, reassignPath, {
          method: "POST",
          body: {
            fromUserId: app.scene.approver,
            toUserId: app.scene.foreign.user,
            reason: "OOO",
          },
        })
      ).status,
    ).toBe(400);

    // Valid reassignment + idempotent replay + conflict on same key
    const move = () => authedFetch(app, admin, reassignPath, {
      method: "POST",
      headers: { "Idempotency-Key": "http-reassign-1" },
      body: {
        fromUserId: app.scene.approver,
        toUserId: app.scene.member,
        reason: "Approver out of office",
      },
    });
    const moveResults = await Promise.all([move(), move()]);
    const moveBodies = await Promise.all(moveResults.map(async res => {
      expect(res.status).toBe(200);
      return await res.json() as ReassignApprovalRequestResponse;
    }));
    expect(moveBodies.map(b => b.replayed).sort()).toEqual([false, true]);
    for (const body of moveBodies) expect(body).toEqual({
      contractVersion: 1,
      status: "moved",
      requestId,
      fromUserId: app.scene.approver,
      toUserId: app.scene.member,
      replayed: body.replayed,
    });

    const conflictRes = await authedFetch(app, admin, reassignPath, {
      method: "POST",
      headers: { "Idempotency-Key": "http-reassign-1" },
      body: {
        fromUserId: app.scene.approver,
        toUserId: app.scene.secondApprover,
        reason: "Different target",
      },
    });
    expect(conflictRes.status).toBe(409);

    // New assignee sees it and approves; old assignee does not see it
    const oldList = (await (
      await authedFetch(app, app.scene.approver, `/api/v1/approval-requests${wsQuery}`)
    ).json()) as ListApprovalRequestsResponse;
    expect(oldList.items.some((i) => i.requestId === requestId)).toBe(false);

    const newList = (await (
      await authedFetch(app, app.scene.member, `/api/v1/approval-requests${wsQuery}`)
    ).json()) as ListApprovalRequestsResponse;
    expect(newList.items.some((i) => i.requestId === requestId)).toBe(true);

    const approveRes = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      {
        method: "POST",
        body: { answer: "approve" },
      },
    );
    expect(approveRes.status).toBe(200);

    // Reassigning a closed approval returns 409
    const closedMove = await authedFetch(app, admin, reassignPath, {
      method: "POST",
      body: {
        fromUserId: app.scene.member,
        toUserId: app.scene.secondApprover,
        reason: "Too late",
      },
    });
    expect(closedMove.status).toBe(409);
  });

  it("supports approval delegation CRUD, delegated pending list/detail/answer, and revocation over HTTP", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const delPath = `/api/v1/approval-delegations${wsQuery}`;
    const nowMs = app.host.clock.now();
    const startsAt = new Date(nowMs - 60_000).toISOString();
    const endsAt = new Date(nowMs + 3_600_000).toISOString();

    // Unauthenticated -> 401
    expect((await fetch(`${app.baseUrl}${delPath}`)).status).toBe(401);

    // Foreign tenant user -> 404 on list, 403 on create
    expect(
      (await authedFetch(app, app.scene.foreign.user, delPath)).status,
    ).toBe(404);

    // Validation: self, foreign target, >365 days, invalid range -> 400
    expect(
      (
        await authedFetch(app, app.scene.approver, delPath, {
          method: "POST",
          body: { toUserId: app.scene.approver, startsAt, endsAt },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedFetch(app, app.scene.approver, delPath, {
          method: "POST",
          body: { toUserId: app.scene.foreign.user, startsAt, endsAt },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedFetch(app, app.scene.approver, delPath, {
          method: "POST",
          body: {
            toUserId: app.scene.member,
            startsAt,
            endsAt: new Date(nowMs + 400 * 86_400_000).toISOString(),
          },
        })
      ).status,
    ).toBe(400);
    // Out-of-JS-Date-range numeric timestamps must be rejected before persistence
    expect(
      (
        await authedFetch(app, app.scene.approver, delPath, {
          method: "POST",
          body: {
            toUserId: app.scene.member,
            startsAt: 8_640_000_000_000_001,
            endsAt: 8_640_000_000_000_002,
          },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedFetch(app, app.scene.approver, delPath, {
          method: "POST",
          body: {
            toUserId: app.scene.member,
            startsAt: -8_640_000_000_000_001,
            endsAt: -8_640_000_000_000_000,
          },
        })
      ).status,
    ).toBe(400);
    const listAfterInvalid = await authedFetch(app, app.scene.approver, delPath);
    expect(listAfterInvalid.status).toBe(200);
    const emptyList =
      (await listAfterInvalid.json()) as ListApprovalDelegationsResponse;
    expect(emptyList.granted).toHaveLength(0);
    expect(emptyList.received).toHaveLength(0);

    // Create delegation (201) + idempotent replay (200) + conflict (409)
    const submitOnce = () => authedFetch(app, app.scene.approver, delPath, {
      method: "POST",
      headers: { "Idempotency-Key": "http-del-1" },
      body: { toUserId: app.scene.member, startsAt, endsAt },
    });
    const pair = await Promise.all([submitOnce(), submitOnce()]);
    expect(pair.map(response => response.status).sort()).toEqual([200, 201]);
    const createRes = pair.find(response => response.status === 201)!;
    const simultaneous = await pair.find(response => response.status === 200)!.json() as CreateApprovalDelegationResponse;
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateApprovalDelegationResponse;
    expect(simultaneous.delegation.id).toBe(created.delegation.id);
    expect(created.replayed).toBe(false);
    expect(created.delegation.status).toBe("active");
    expect(created.delegation.fromUserId).toBe(app.scene.approver);
    expect(created.delegation.toUserId).toBe(app.scene.member);

    const replayRes = await authedFetch(app, app.scene.approver, delPath, {
      method: "POST",
      headers: { "Idempotency-Key": "http-del-1" },
      body: { toUserId: app.scene.member, startsAt, endsAt },
    });
    expect(replayRes.status).toBe(200);
    expect(
      ((await replayRes.json()) as CreateApprovalDelegationResponse).replayed,
    ).toBe(true);

    const conflictRes = await authedFetch(app, app.scene.approver, delPath, {
      method: "POST",
      headers: { "Idempotency-Key": "http-del-1" },
      body: {
        toUserId: app.scene.member,
        startsAt,
        endsAt: new Date(nowMs + 7_200_000).toISOString(),
      },
    });
    expect(conflictRes.status).toBe(409);

    // Granted vs received lists
    const approverList = (await (
      await authedFetch(app, app.scene.approver, delPath)
    ).json()) as ListApprovalDelegationsResponse;
    expect(approverList.granted).toHaveLength(1);
    expect(approverList.received).toHaveLength(0);

    const memberList = (await (
      await authedFetch(app, app.scene.member, delPath)
    ).json()) as ListApprovalDelegationsResponse;
    expect(memberList.granted).toHaveLength(0);
    expect(memberList.received).toHaveLength(1);

    // Delegate sees pending approval assigned to approver with onBehalfOf metadata
    const { requestId } = await openDueChangeWithApproval(app, "2027-02-28");
    const pendingRes = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests${wsQuery}`,
    );
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as ListApprovalRequestsResponse;
    const delegatedItem = pendingBody.items.find(
      (entry) => entry.requestId === requestId,
    );
    expect(delegatedItem).toBeDefined();
    expect(delegatedItem?.onBehalfOfUserId).toBe(app.scene.approver);
    expect(delegatedItem?.onBehalfOfName).toBeTruthy();

    // Delegate can inspect detail and answer with onBehalfOfUserId
    const detailRes = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}${wsQuery}`,
    );
    expect(detailRes.status).toBe(200);

    const answerRes = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      {
        method: "POST",
        body: {
          answer: "approve",
          onBehalfOfUserId: app.scene.approver,
        },
      },
    );
    expect(answerRes.status).toBe(200);
    const receipt = await app.host.receipt(app.scene.tenantId, requestId);
    expect(receipt?.decisions).toEqual([
      {
        actor: app.scene.member,
        answer: "approve",
        onBehalfOf: app.scene.approver,
      },
    ]);

    // Non-owner cannot revoke -> 403; owner revokes -> 200 (and idempotent replay)
    const revokePath = `/api/v1/approval-delegations/${encodeURIComponent(created.delegation.id)}${wsQuery}`;
    const nonOwner = await authedFetch(app, app.scene.member, revokePath, { method: "DELETE" });
    expect(nonOwner.status).toBe(403);
    expect(await nonOwner.json()).toEqual({
      contractVersion: 1, error: { code: "FORBIDDEN", messageKey: "error.forbidden" },
    });

    const refused = await app.db.kysely.selectFrom("outbox_events").selectAll()
      .where("event_type", "=", "approval.revoke.denied").execute();
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      workspace_id: app.scene.tenantId, actor_user_id: app.scene.member,
      action: "approval.revoke", target_id: created.delegation.id, reason_code: "FORBIDDEN", outcome: "denied",
    });
    expect(JSON.parse(refused[0]!.payload_json)).toEqual({
      schemaVersion: 1, workspaceId: app.scene.tenantId, actorUserId: app.scene.member,
      delegationId: created.delegation.id,
    });

    const malformed = await authedFetch(app, app.scene.approver, revokePath, {
      method: "DELETE", body: { unexpected145: "not-for-output" },
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { details: { fields: ["unexpected145"] } } });

    const revoke = () => authedFetch(app, app.scene.approver, revokePath, {
      method: "DELETE",
    });
    const revokeResults = await Promise.all([revoke(), revoke()]);
    const revokeBodies = await Promise.all(revokeResults.map(async res => {
      expect(res.status).toBe(200);
      return await res.json() as RevokeApprovalDelegationResponse;
    }));
    expect(revokeBodies.map(b => b.replayed).sort()).toEqual([false, true]);
    for (const body of revokeBodies) expect(body).toEqual({
      contractVersion: 1,
      delegationId: created.delegation.id,
      status: "revoked",
      replayed: body.replayed,
    });

    // After revocation, a new approval for approver is no longer visible to member
    const { requestId: nextReqId } = await openDueChangeWithApproval(
      app,
      "2027-03-05",
    );
    const afterList = (await (
      await authedFetch(app, app.scene.member, `/api/v1/approval-requests${wsQuery}`)
    ).json()) as ListApprovalRequestsResponse;
    expect(afterList.items.some((entry) => entry.requestId === nextReqId)).toBe(
      false,
    );
    expect(
      (
        await authedFetch(
          app,
          app.scene.member,
          `/api/v1/approval-requests/${encodeURIComponent(nextReqId)}${wsQuery}`,
        )
      ).status,
    ).toBe(403);
  });
});
