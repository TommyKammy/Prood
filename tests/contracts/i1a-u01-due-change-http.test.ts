import { checkEvidence } from "../control-evidence.js";
import { fixtureWrite } from "../fixture-submission.js";
import { approvalTargets, guardRejectedWrite } from "./rejected-write.js";
import { observeAuthorization } from "./authorization-evidence.js";
import type { AuthorizationEvaluatorPort } from "@prood/application";
import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_TAB_KEYS } from "@prood/domain";
import type { DbDriverKind, ProjectViewTabListResponse } from "@prood/contracts";
import { openProodU01App, type ProodU01App } from "./prood-u01-app.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];
const signal = () => new AbortController().signal;

async function createApprovalForOp(
  app: ProodU01App,
  operationId: string,
): Promise<string> {
  const approvalPort = app.host.approvals(app.scene.tenantId);
  const created = await approvalPort.create(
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
    `create-${operationId}`,
    signal(),
  );
  expect(created.status).toBe("created");
  return created.status === "created" ? created.requestId : "";
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function openApp(authzEvaluator?: AuthorizationEvaluatorPort): Promise<ProodU01App> {
  const app = await openProodU01App({ driver: targetDb, ...(authzEvaluator ? { authzEvaluator } : {}) });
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
  return fetch(`${app.baseUrl}${path}`, fixtureWrite(path, {
    method: init.method ?? "GET",
    headers: {
      ...headers,
      cookie: cookieHeader,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }));
}

// Each app owns a fresh database/schema. Include queued work, not just visible
// HTTP state. Denial audit events are allowed and must not count as successes.
async function workflowState(app: ProodU01App) {
  const db = app.db.kysely;
  return {
    taskIds: await db.selectFrom("tasks").select("id").orderBy("id").execute(),
    task: await db.selectFrom("tasks").select(["title", "deleted_at", "due_on", "version", "subject_content_version"])
      .where("id", "=", app.taskRef).executeTakeFirstOrThrow(),
    operations: await db.selectFrom("approval_operations").select(["id", "state"]).orderBy("id").execute(),
    approvals: await db.selectFrom("task_approvals").select(["id", "status", "version"]).orderBy("id").execute(),
    answers: await db.selectFrom("task_approval_answers").select("id").orderBy("id").execute(),
    deliveries: await db.selectFrom("workflow_deliveries").select(["event_id", "event_type"]).orderBy("id").execute(),
    inbox: await db.selectFrom("inbox_items").select("id").orderBy("id").execute(),
    email: await db.selectFrom("email_notifications").select("id").orderBy("id").execute(),
    successfulEvents: await db.selectFrom("outbox_events")
      .select(["event_id", "event_type", "actor_user_id", "target_id"])
      .where("outcome", "=", "succeeded").orderBy("event_id").execute(),
  };
}

async function setWorkspaceRole(app: ProodU01App, role: "viewer" | "member") {
  const result = await app.db.kysely.updateTable("workspace_memberships").set({ role })
    .where("workspace_id", "=", app.scene.tenantId).where("user_id", "=", app.scene.requester).executeTakeFirst();
  expect(result.numUpdatedRows).toBe(1n);
}

async function expectAudit(app: ProodU01App, type: string, actor: string, target: string, reason: string | null) {
  const rows = await app.db.kysely.selectFrom("outbox_events")
    .select(["event_id", "actor_user_id", "target_id", "outcome", "reason_code"])
    .where("workspace_id", "=", app.scene.tenantId).where("event_type", "=", type).execute();
  checkEvidence("audit", type, rows, values => values.slice(1), values => expect(values).toEqual([{
    event_id: expect.any(String), actor_user_id: actor, target_id: target,
    outcome: reason === null ? "succeeded" : "denied", reason_code: reason,
  }]));
  return rows[0]!.event_id;
}

describe(`Draflow U-01 HTTP API & openProodU01App contracts (${targetDb})`, () => {
  it.each(["external", "foreign"])("audits denied command lookup (%s) without using caller text as a target", async kind => {
    const app = await openApp();
    const before = await workflowState(app);
    const actor = kind === "foreign" ? app.scene.foreign.user : "external-principal";
    const result = await app.host.commandResult({
      tenantId: app.scene.tenantId, actor,
      commandType: "execute", commandId: "untrusted-command-text",
    });
    expect(result).toEqual({ status: "rejected", reason: "forbidden" });
    expect(await workflowState(app)).toEqual(before);
    expect(await app.db.kysely.selectFrom("outbox_events")
      .select(["target_id", "actor_user_id", "reason_code"])
      .where("event_type", "=", "approval.command.read.denied")
      .where("outcome", "=", "denied").execute())
      .toEqual([{ target_id: null, actor_user_id: kind === "foreign" ? actor : null, reason_code: "FORBIDDEN" }]);
  });

  it.each([true, false])("serializes duplicate due requests (keyed=%s)", async (keyed) => {
    const app = await openApp();
    const { tenantId, requester } = app.scene;
    const path = `/api/v1/tasks/${app.taskRef}/due-change-requests?workspaceId=${tenantId}`;
    const submit = (key: string) => authedFetch(app, requester, path, {
      method: "POST", body: { requestedDueOn: "2027-03-11", ...(keyed ? { idempotencyKey: key } : {}) },
    });
    // Set up one authenticated session before racing the two business requests.
    expect((await authedFetch(app, requester, path)).status).toBe(200);
    const responses = await Promise.all([submit("first-operation"), submit("first-operation")]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 201]);
    const state = await workflowState(app);
    expect(state.operations).toHaveLength(1);
    const ids = await Promise.all(responses.map(async response =>
      (await response.json() as { request: { operationId: string } }).request.operationId));
    expect(ids).toEqual([state.operations[0]!.id, state.operations[0]!.id]);
    expect(state.deliveries).toEqual([{
      event_type: "operation.requested",
      event_id: state.successfulEvents.find(e => e.event_type === "dueChange.requested")!.event_id,
    }]);
    expect(state.successfulEvents.filter(e => e.event_type === "dueChange.requested")).toHaveLength(1);
    expect((await submit("first-operation")).status).toBe(200);
    expect(await workflowState(app)).toEqual(state);
    const withdraw = () => authedFetch(app, requester,
      `/api/v1/due-change-requests/${ids[0]}/withdraw?workspaceId=${tenantId}`,
      { method: "POST", body: keyed ? { idempotencyKey: "withdraw-first" } : {} });
    const withdrawals = await Promise.all([withdraw(), withdraw()]);
    expect(withdrawals.map(response => response.status)).toEqual([200, 200]);
    for (const response of withdrawals) {
      expect(await response.json()).toMatchObject({ request: { operationId: ids[0], status: "canceled" } });
    }
    const canceled = await workflowState(app);
    expect((await withdraw()).status).toBe(200);
    expect(await workflowState(app)).toEqual(canceled);
    expect((await submit("second-operation")).status).toBe(201);
    const reopened = await workflowState(app);
    expect(reopened.operations).toHaveLength(2);
    if (keyed) {
      // A delayed retry must resolve to the old request, even with an identical new one pending.
      const delayed = await submit("first-operation");
      expect(delayed.status).toBe(200);
      expect(await delayed.json()).toMatchObject({
        idempotentReplay: true, request: { operationId: ids[0], status: "canceled" },
      });
      const changed = await authedFetch(app, requester, path, {
        method: "POST", body: { requestedDueOn: "2027-03-11", reason: "changed", idempotencyKey: "first-operation" },
      });
      expect(changed.status).toBe(409);
      expect(await workflowState(app)).toEqual(reopened);
    }
  });

  it.each(["off", "shadow", "dual"] as const)("rejects a viewer's due change without creating a request, notifications or success audit (%s)", async (mode) => {
    const evidence = observeAuthorization(mode);
    const app = await openApp(evidence.evaluator);
    const { tenantId, requester } = app.scene;
    const db = app.db.kysely;
    const path = `/api/v1/tasks/${app.taskRef}/due-change-requests?workspaceId=${tenantId}`;
    const submit = async (role: "viewer" | "member") => {
      evidence.beginRequest();
      const response = await authedFetch(app, requester, path, {
        method: "POST",
        headers: { "idempotency-key": "viewer-due-change" },
        body: { requestedDueOn: "2027-02-15" },
      });
      const target = {
        entryPoint: "api", resourceType: "task", resourceId: app.taskRef,
        workspaceId: tenantId, actorUserId: requester, workspaceRole: role,
      } as const;
      evidence.expectAgreement({ ...target, action: "read", allowed: true });
      evidence.expectAgreement({ ...target, action: "write", allowed: role === "member" });
      return response;
    };
    const denials = () => db.selectFrom("outbox_events").select(["actor_user_id", "target_id", "reason_code"])
      .where("event_type", "=", "dueChange.request.denied").where("outcome", "=", "denied").execute();
    const denial = { actor_user_id: requester, target_id: app.taskRef, reason_code: "FORBIDDEN" };

    await setWorkspaceRole(app, "viewer");
    expect((await authedFetch(app, requester, path)).status).toBe(200);
    const before = await workflowState(app);
    const guardSubmission = () => guardRejectedWrite(app.db, approvalTargets, {
      workspace_id: tenantId, event_type: "dueChange.request.denied", actor_user_id: requester,
      channel: "api", target_id: app.taskRef, reason_code: "FORBIDDEN",
    });
    const verifyInitial = await guardSubmission();
    expect((await submit("viewer")).status).toBe(403);
    await verifyInitial();
    expect(await workflowState(app)).toEqual(before);
    expect(await denials()).toEqual([denial]);
    expect(await db.selectFrom("idempotency_records").select("target_id")
      .where("actor_user_id", "=", requester).where("idempotency_key", "=", "viewer-due-change")
      .execute()).toEqual([]);

    // Identical actor, body and key: only the write permission changes.
    await setWorkspaceRole(app, "member");
    const accepted = await submit("member");
    expect(accepted.status).toBe(201);
    const { request } = await accepted.json() as { request: { operationId: string } };
    const after = await workflowState(app);
    expect(after.task).toEqual(before.task);
    expect(after.operations.map(row => row.id)).toEqual([request.operationId]);
    const events = after.successfulEvents.filter(row => row.event_type === "dueChange.requested");
    checkEvidence("audit", "dueChange.requested", events, rows => rows.slice(1), rows =>
      expect(rows).toEqual([expect.objectContaining({ actor_user_id: requester, target_id: request.operationId })]));
    expect(after.deliveries).toEqual([{ event_type: "operation.requested", event_id: events[0]!.event_id }]);

    expect(await denials()).toEqual([denial]);
    // A stored success must not bypass the current role on replay.
    await setWorkspaceRole(app, "viewer");
    const verifyReplay = await guardSubmission();
    expect((await submit("viewer")).status).toBe(403);
    await verifyReplay();
    expect(await workflowState(app)).toEqual(after);
    checkEvidence("audit", "dueChange.request.denied/replay", await denials(), rows => rows.slice(1),
      rows => expect(rows).toEqual([denial, denial]));
  });

  describe.each(["off", "shadow", "dual"] as const)("evidence: %s", mode => {
    it("requires write access to rename a task", async () => {
      const evidence = observeAuthorization(mode);
      const app = await openApp(evidence.evaluator);
      const { requester, tenantId } = app.scene;
      const before = await workflowState(app);
      const title = "Reviewed task title";
      for (const role of ["viewer", "member"] as const) {
        await setWorkspaceRole(app, role);
        const verifyDenied = role === "viewer" ? await guardRejectedWrite(app.db, approvalTargets, {
          workspace_id: tenantId, event_type: "task.update.denied", actor_user_id: requester,
          channel: "web", target_id: app.taskRef, reason_code: "FORBIDDEN",
        }) : undefined;
        evidence.beginRequest();
        const response = await authedFetch(app, requester, "/api/v1/tasks/" + app.taskRef, {
          method: "PATCH", body: { title, expectedVersion: before.task.version },
        });
        evidence.expectAgreement({
          entryPoint: "web", workspaceId: tenantId, actorUserId: requester, workspaceRole: role,
          resourceType: "task", resourceId: app.taskRef, action: "write", allowed: role === "member",
        });
        if (role === "viewer") {
          expect(response.status).toBe(403);
          await verifyDenied!();
          expect(await workflowState(app)).toEqual(before);
          await expectAudit(app, "task.update.denied", requester, app.taskRef, "FORBIDDEN");
        } else {
          expect(response.status).toBe(200);
          expect((await workflowState(app)).task).toMatchObject({ title, version: before.task.version + 1 });
          await expectAudit(app, "task.updated", requester, app.taskRef, null);
        }
      }
    });

    it("allows only the requester to withdraw a pending request", async () => {
      const evidence = observeAuthorization(mode);
      const app = await openApp(evidence.evaluator);
      const { tenantId, member, requester } = app.scene;
      const query = "?workspaceId=" + tenantId;
      const created = await authedFetch(app, requester, "/api/v1/tasks/" + app.taskRef + "/due-change-requests" + query, {
        method: "POST", body: { requestedDueOn: "2027-02-10" },
      });
      expect(created.status).toBe(201);
      const { request: { operationId } } = await created.json() as { request: { operationId: string } };
      const before = await workflowState(app);
      const withdraw = (user: string) => authedFetch(app, user, "/api/v1/due-change-requests/" + operationId + "/withdraw" + query,
        { method: "POST", body: { idempotencyKey: "withdraw-evidence" } });
      const verifyWithdraw = await guardRejectedWrite(app.db, approvalTargets, {
        workspace_id: tenantId, event_type: "dueChange.withdraw.denied", actor_user_id: member,
        channel: "api", target_id: operationId, reason_code: "FORBIDDEN",
      });
      expect((await withdraw(member)).status).toBe(403);
      await verifyWithdraw();
      expect(await workflowState(app)).toEqual(before);
      await expectAudit(app, "dueChange.withdraw.denied", member, operationId, "FORBIDDEN");
      const response = await withdraw(requester);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ request: { operationId, status: "canceled" } });
      const after = await workflowState(app);
      expect(after.task).toEqual(before.task);
      expect(after.operations).toEqual([{ id: operationId, state: "canceled" }]);
      checkEvidence("audit", "operation.canceled", after.successfulEvents.filter(row => row.event_type === "operation.canceled"),
        rows => rows.slice(1), rows => expect(rows).toEqual([
          expect.objectContaining({ actor_user_id: requester, target_id: operationId }),
        ]));
      const revoked = await app.db.kysely.deleteFrom("workspace_memberships")
        .where("workspace_id", "=", app.scene.tenantId).where("user_id", "=", requester).executeTakeFirst();
      expect(Number(revoked.numDeletedRows)).toBe(1);
      const verifyRevoked = await guardRejectedWrite(app.db, approvalTargets, {
        workspace_id: app.scene.tenantId, actor_user_id: requester, channel: "api",
        event_type: "dueChange.withdraw.denied", target_id: operationId, reason_code: "FORBIDDEN",
      });
      expect((await withdraw(requester)).status).toBe(404);
      await verifyRevoked();
    });

    it("distinguishes task visibility from approval authority", async () => {
      const evidence = observeAuthorization(mode);
      const app = await openApp(evidence.evaluator);
      const { tenantId, requester, member, approver } = app.scene;
      const query = "?workspaceId=" + tenantId;
      const created = await authedFetch(app, requester, "/api/v1/tasks/" + app.taskRef + "/due-change-requests" + query, {
        method: "POST", body: { requestedDueOn: "2027-02-10" },
      });
      expect(created.status).toBe(201);
      const { request } = await created.json() as { request: { operationId: string } };
      const id = await createApprovalForOp(app, request.operationId);
      const before = await workflowState(app);
      for (const actor of [member, approver]) {
        const verifyDenied = actor === member ? await guardRejectedWrite(app.db, approvalTargets, {
          workspace_id: tenantId, event_type: "approval.answer.denied", actor_user_id: member,
          channel: "api", target_id: id, reason_code: "NOT_ASSIGNED",
        }) : undefined;
        evidence.beginRequest();
        const response = await authedFetch(app, actor, "/api/v1/approval-requests/" + id + "/answer" + query, {
          method: "POST", body: { answer: "approve", requestKey: "approval-" + actor },
        });
        evidence.expectAgreement({
          entryPoint: "api", workspaceId: tenantId, actorUserId: actor, workspaceRole: "member",
          resourceType: "task", resourceId: app.taskRef, action: "read", allowed: true,
        });
        if (actor === member) {
          expect(response.status).toBe(403);
          await verifyDenied!();
          expect(await workflowState(app)).toEqual(before);
          await expectAudit(app, "approval.answer.denied", member, id, "NOT_ASSIGNED");
        } else {
          expect(response.status).toBe(200);
          const after = await workflowState(app);
          expect(after.answers).toHaveLength(1);
          const event = await expectAudit(app, "approval.decision.committed", approver, id, null);
          expect(after.deliveries).toContainEqual({ event_type: "approval.decision.committed", event_id: event });
        }
      }
    });

    it.each(["share", "delete"] as const)("checks viewer refusal and member success for %s", async operation => {
      const evidence = observeAuthorization(mode);
      const app = await openApp(evidence.evaluator);
      const { requester, tenantId } = app.scene;
      const db = app.db.kysely;
      const project = new URL(app.urls.task, app.baseUrl).searchParams.get("project")!;
      const views = "/api/v1/projects/" + project + "/views";
      const read = async () => {
        const result = await authedFetch(app, requester, views);
        expect(result.status).toBe(200);
        return (await result.json() as ProjectViewTabListResponse).settings!;
      };
      const sharing = operation === "share";
      const target = sharing ? project : app.taskRef;
      const settings = sharing ? await read() : undefined;
      const layout = { order: [...PROJECT_TAB_KEYS], hidden: ["calendar"], defaultKey: "board" };
      const before = await workflowState(app);
      for (const role of ["viewer", "member"] as const) {
        await setWorkspaceRole(app, role);
        const verifyDenied = role === "viewer" ? await guardRejectedWrite(app.db,
          sharing ? ["project_view_tabs", "project_tab_settings"] : approvalTargets, {
          workspace_id: tenantId, event_type: sharing ? "project.view_tab.write.denied" : "task.delete.denied", actor_user_id: requester,
          channel: "web", target_id: target, reason_code: "FORBIDDEN",
        }) : undefined;
        evidence.beginRequest();
        const result = sharing
          ? await authedFetch(app, requester, views + "/settings", {
              method: "PUT", body: { expectedRevision: settings!.revision, scope: "shared", layout },
            })
          : await authedFetch(app, requester, "/api/v1/tasks/" + target + "?expectedVersion=" + before.task.version, { method: "DELETE" });
        const actor = { entryPoint: "web", actorUserId: requester, workspaceId: tenantId, workspaceRole: role } as const;
        evidence.expectAgreement({ ...actor, resourceId: target, resourceType: sharing ? "project" : "task", action: "read", allowed: true });
        evidence.expectAgreement({ ...actor, resourceId: target, resourceType: sharing ? "view_tab" : "task",
          action: sharing ? "write" : "delete", allowed: role === "member" });
        if (role === "viewer") {
          expect(result.status).toBe(403);
          await verifyDenied!();
          expect(await workflowState(app)).toEqual(before);
          if (sharing) expect(await read()).toEqual(settings);
          await expectAudit(app, sharing ? "project.view_tab.write.denied" : "task.delete.denied", requester, target, "FORBIDDEN");
        } else {
          expect(result.status).toBe(200);
          if (sharing) expect((await read()).shared).toEqual(layout);
          else expect((await db.selectFrom("tasks").select("deleted_at").where("id", "=", target).executeTakeFirstOrThrow()).deleted_at).not.toBeNull();
          await expectAudit(app, sharing ? "project.view_tab.reordered" : "task.deleted", requester, target, null);
        }
      }
    });
  });

  it("enforces authentication, tenant isolation, and role checks across all 5 endpoints", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const taskPath = `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`;

    // Unauthenticated -> 401
    const unauth = await fetch(`${app.baseUrl}${taskPath}`);
    expect(unauth.status).toBe(401);

    // Foreign tenant user cannot read or request on main workspace task -> 404
    const guardForeign = (event_type: string) => guardRejectedWrite(app.db, approvalTargets, {
      workspace_id: app.scene.tenantId, event_type, actor_user_id: app.scene.foreign.user,
      channel: "api", target_id: app.taskRef, reason_code: "FORBIDDEN",
    });
    const verifyForeignList = await guardForeign("dueChange.read.denied");
    const foreignList = await authedFetch(app, app.scene.foreign.user, taskPath);
    expect(foreignList.status).toBe(404);
    await verifyForeignList();
    const verifyForeignCreate = await guardForeign("dueChange.request.denied");
    const foreignCreate = await authedFetch(app, app.scene.foreign.user, taskPath, {
      method: "POST",
      body: { requestedDueOn: "2027-02-15" },
    });
    expect(foreignCreate.status).toBe(404);
    await verifyForeignCreate();

    const denied = await app.db.kysely.selectFrom("outbox_events")
      .select(["action", "actor_user_id", "target_id", "reason_code"])
      .where("actor_user_id", "=", app.scene.foreign.user)
      .where("outcome", "=", "denied").orderBy("action").execute();
    expect(denied).toEqual(["dueChange.read", "dueChange.request"].map(action => ({
      action, actor_user_id: app.scene.foreign.user, target_id: app.taskRef, reason_code: "FORBIDDEN",
    })));

    // Missing workspaceId on workspace-scoped endpoints -> 400
    const missingWs = await authedFetch(
      app,
      app.scene.approver,
      "/api/v1/approval-requests",
    );
    expect(missingWs.status).toBe(400);

    // Create a due-change request as requester
    const createdRes = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      body: { requestedDueOn: "2027-02-10" },
    });
    expect(createdRes.status).toBe(201);
    const createdJson = (await createdRes.json()) as {
      request: { operationId: string; status: string };
    };
    expect(createdJson.request.status).toBe("pending");
    const operationId = createdJson.request.operationId;

    // Open workflow approval request via ApprovalPort (simulating Draflow worker)
    const requestId = await createApprovalForOp(app, operationId);

    const pending = await workflowState(app);
    const taskUrl = `/api/v1/tasks/${app.taskRef}`;
    const version = pending.task.version;
    const projectId = new URL(app.urls.task, app.baseUrl).searchParams.get("project");
    expect(projectId).toBeTruthy();
    const unknownFieldId = "cfd_01j00000000000000000000000";
    const projectTasks = `/api/v1/projects/${projectId}/tasks`;
    for (const [method, url, body, field] of [
      ["POST", projectTasks, { title: "not created", customFields: { typo: "private-value" } }, "typo"],
      ["POST", projectTasks, { title: "not created",
        customFields: { [unknownFieldId]: "private-value" } }, unknownFieldId],
      ["PATCH", taskUrl, { expectedVersion: version, dueOn: "2027-03-02",
        customFields: { [unknownFieldId]: "private-value" } }, unknownFieldId],
      ["POST", projectTasks + "/bulk", { action: "shiftSchedule", taskIds: [app.taskRef],
        scheduleShift: { days: 1, expectedVersions: { [app.taskRef]: version, typo: "private-value" } } }, "typo"],
      ["PATCH", taskUrl, { expectedVersion: version, workLog: {
        id: "test-work-log", date: "2027-03-01", hours: 1, typo: "private-value",
      } }, "typo"],
      ["PATCH", taskUrl, { expectedVersion: version, workLog: {
        action: "cancel", id: "test-work-log", reason: "private-value", hours: 1,
      } }, "hours"],
      ["PATCH", taskUrl, { expectedVersion: version, dueOn: "2027-03-02",
        customFields: { typo: "private-value" } }, "typo"],
      ["PUT", taskUrl + "/custom-fields", { expectedTaskVersion: version,
        values: { typo: "private-value" } }, "typo"],
    ] as const) {
      const response = await authedFetch(app, app.scene.requester, method === "POST" ? url : url + wsQuery, { method, body });
      expect(response.status).toBe(400);
      const payload = await response.json();
      expect(payload).toMatchObject({ error: { details: { fields: [field] } } });
      expect(JSON.stringify(payload)).not.toContain("private-value");
      expect(await workflowState(app)).toEqual(pending);
    }
    // Reject the whole request before applying any valid subset.
    for (const [method, path, user, body] of [
      ["PATCH", `/api/v1/tasks/${app.taskRef}${wsQuery}`, app.scene.requester,
        { dueOn: "2027-03-02", expectedVersion: pending.task.version }],
      ["POST", taskPath, app.scene.requester, { requestedDueOn: "2027-03-02" }],
      ["POST", `/api/v1/approval-requests/${requestId}/answer${wsQuery}`, app.scene.approver,
        { answer: "approve", requestKey: "unknown-field-answer" }],
    ] as const) {
      for (const inQuery of [true, false]) {
        const response = await authedFetch(app, user, path + (inQuery ? "&typo=private-value" : ""), {
          method, body: inQuery ? body : { ...body, typo: "private-value" },
        });
        expect(response.status).toBe(400);
        const payload = await response.json();
        expect(payload).toMatchObject({ error: { details: { fields: ["typo"] } } });
        expect(JSON.stringify(payload)).not.toContain("private-value");
        expect(await workflowState(app)).toEqual(pending);
      }
    }

    // Non-requester cannot withdraw -> 403
    const memberWithdraw = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/due-change-requests/${encodeURIComponent(operationId)}/withdraw${wsQuery}`,
      { method: "POST", body: {} },
    );
    expect(memberWithdraw.status).toBe(403);
    expect(await workflowState(app)).toEqual(pending);

    // Foreign user cannot withdraw -> 404
    const foreignWithdraw = await authedFetch(
      app,
      app.scene.foreign.user,
      `/api/v1/due-change-requests/${encodeURIComponent(operationId)}/withdraw${wsQuery}`,
      { method: "POST", body: {} },
    );
    expect(foreignWithdraw.status).toBe(404);
    const withdrawals = await app.db.kysely.selectFrom("outbox_events")
      .select(["actor_user_id", "target_id"]).where("event_type", "=", "dueChange.withdraw.denied")
      .where("outcome", "=", "denied").execute();
    expect(withdrawals).toEqual(expect.arrayContaining([
      { actor_user_id: app.scene.member, target_id: operationId },
      { actor_user_id: app.scene.foreign.user, target_id: operationId },
    ]));

    // Non-approver sees empty approval-requests list and cannot answer -> 403
    const memberApprovals = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests${wsQuery}`,
    );
    expect(memberApprovals.status).toBe(200);
    expect(
      ((await memberApprovals.json()) as { items: unknown[] }).items,
    ).toHaveLength(0);

    const memberAnswer = await authedFetch(
      app,
      app.scene.member,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "rk-member" } },
    );
    expect(memberAnswer.status).toBe(403);
    expect(await app.db.kysely.selectFrom("outbox_events").select(["actor_user_id", "target_id"])
      .where("event_type", "=", "approval.answer.denied").where("outcome", "=", "denied")
      .execute()).toContainEqual({ actor_user_id: app.scene.member, target_id: requestId });
    expect(await workflowState(app)).toEqual(pending);

    // Foreign user cannot list or answer -> 404 / 403
    const foreignApprovals = await authedFetch(
      app,
      app.scene.foreign.user,
      `/api/v1/approval-requests${wsQuery}`,
    );
    expect(foreignApprovals.status).toBe(404);
  });

  it("handles idempotency keys (header, body, replay, mismatch, conflict) on create and answer", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const taskPath = `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`;

    // Header + mismatched body key -> 400
    const mismatch = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      headers: { "idempotency-key": "k-header" },
      body: { requestedDueOn: "2027-02-12", idempotencyKey: "k-body" },
    });
    expect(mismatch.status).toBe(400);

    // First create -> 201
    const submitOnce = () => authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      headers: { "idempotency-key": "k-create-1" },
      body: { requestedDueOn: "2027-02-12" },
    });
    const pair = await Promise.all([submitOnce(), submitOnce()]);
    expect(pair.map(response => response.status).sort()).toEqual([200, 201]);
    const first = pair.find(response => response.status === 201)!;
    const simultaneous = await pair.find(response => response.status === 200)!.json() as { request: { operationId: string } };
    expect(first.status).toBe(201);
    const firstJson = (await first.json()) as {
      request: { operationId: string };
    };

    expect(simultaneous.request.operationId).toBe(firstJson.request.operationId);
    const submitted = await workflowState(app);
    // Replay same key & payload -> 200 with same operationId
    const replay = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      headers: { "idempotency-key": "k-create-1" },
      body: { requestedDueOn: "2027-02-12" },
    });
    expect(replay.status).toBe(200);
    const replayJson = (await replay.json()) as {
      request: { operationId: string };
    };
    expect(replayJson.request.operationId).toBe(firstJson.request.operationId);
    expect(await workflowState(app)).toEqual(submitted);

    // Same key with different payload -> 409
    const conflict = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      headers: { "idempotency-key": "k-create-1" },
      body: { requestedDueOn: "2027-02-20" },
    });
    expect(conflict.status).toBe(409);
    expect(await workflowState(app)).toEqual(submitted);

    // Create approval and test Idempotency-Key header fallback + mismatch on answer
    const requestId = await createApprovalForOp(
      app,
      firstJson.request.operationId,
    );
    const answerPath = `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`;

    const verifyAnswerMismatch = await guardRejectedWrite(app.db, approvalTargets);
    const answerMismatch = await authedFetch(app, app.scene.approver, answerPath, {
      method: "POST",
      headers: { "idempotency-key": "rk-a" },
      body: { answer: "approve", requestKey: "rk-b" },
    });
    expect(answerMismatch.status).toBe(400);
    await verifyAnswerMismatch();

    // Header-only Idempotency-Key accepted as requestKey
    const answered = await authedFetch(app, app.scene.approver, answerPath, {
      method: "POST",
      headers: { "idempotency-key": "rk-header-only" },
      body: { answer: "approve" },
    });
    expect(answered.status).toBe(200);
    expect((await answered.json()) as { status: string }).toMatchObject({
      status: "accepted",
    });

    const committed = await workflowState(app);
    expect(committed.answers).toHaveLength(1);
    const decisions = committed.successfulEvents.filter(row => row.event_type === "approval.decision.committed");
    expect(decisions).toHaveLength(1);
    expect(committed.deliveries.filter(row => row.event_type === "approval.decision.committed"))
      .toEqual([{ event_type: "approval.decision.committed", event_id: decisions[0]!.event_id }]);

    // Idempotent replay of answer
    const answeredAgain = await authedFetch(app, app.scene.approver, answerPath, {
      method: "POST",
      headers: { "idempotency-key": "rk-header-only" },
      body: { answer: "approve" },
    });
    expect(answeredAgain.status).toBe(200);
    expect((await answeredAgain.json()) as { replayed?: boolean }).toMatchObject({
      replayed: true,
    });
    expect(await workflowState(app)).toEqual(committed);
    const revoked = await app.db.kysely.deleteFrom("workspace_memberships")
      .where("workspace_id", "=", app.scene.tenantId).where("user_id", "=", app.scene.approver).executeTakeFirst();
    expect(Number(revoked.numDeletedRows)).toBe(1);
    const verifyRevoked = await guardRejectedWrite(app.db, approvalTargets, {
      workspace_id: app.scene.tenantId, actor_user_id: app.scene.approver, channel: "api",
      event_type: "approval.answer.denied", target_id: requestId, reason_code: "FORBIDDEN",
    });
    expect((await authedFetch(app, app.scene.approver, answerPath, {
      method: "POST", headers: { "idempotency-key": "rk-header-only" }, body: { answer: "approve" },
    })).status).toBe(403);
    await verifyRevoked();
  });

  it("reports all 7 statuses and calendar reflection states accurately", async () => {
    const app = await openApp();
    const wsQuery = `?workspaceId=${encodeURIComponent(app.scene.tenantId)}`;
    const taskPath = `/api/v1/tasks/${encodeURIComponent(app.taskRef)}/due-change-requests${wsQuery}`;
    const commands = app.host.commands!.port(app.scene.tenantId);

    const getLatest = async (operationId: string) => {
      const res = await authedFetch(app, app.scene.requester, taskPath);
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        items: Array<{
          operationId: string;
          status: string;
          calendar: { status: string; reference?: string };
        }>;
      };
      return json.items.find((item) => item.operationId === operationId)!;
    };

    // 1. pending -> approved -> applied (calendar pending) -> applied (calendar reflected)
    const op1Res = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      body: { requestedDueOn: "2027-02-14" },
    });
    expect(op1Res.status).toBe(201);
    const op1Id = (
      (await op1Res.json()) as { request: { operationId: string } }
    ).request.operationId;
    expect((await getLatest(op1Id)).status).toBe("pending");

    const req1Id = await createApprovalForOp(app, op1Id);

    const ans1 = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(req1Id)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "rk-1" } },
    );
    expect(ans1.status).toBe(200);
    expect(await getLatest(op1Id)).toMatchObject({
      status: "approved",
      calendar: { status: "pending" },
    });

    const beforeApply = await app.host.record(app.scene.tenantId);
    const apply = () => commands.execute({
      type: "apply", commandId: `apply-${op1Id}`, operationId: op1Id, input: {},
    }, signal());
    const applied = await Promise.all([apply(), apply()]);
    for (const result of applied) expect(result.status).toBe("succeeded");
    expect(applied.map(r => r.status === "succeeded" && r.replayed).sort()).toEqual([false, true]);
    expect(await app.host.record(app.scene.tenantId)).toMatchObject({
      subject: "2027-02-14", recordVersion: beforeApply.recordVersion + 1,
    });
    expect(await getLatest(op1Id)).toMatchObject({
      status: "applied",
      calendar: { status: "pending" },
    });

    const changed = await app.db.uow.run(repos => repos.outbox.listAll());
    expect(changed.filter(e => e.eventType === "task.dueDateChanged")).toEqual([
      expect.objectContaining({ workspaceId: app.scene.tenantId, actorUserId: app.scene.requester,
        outcome: "succeeded", targetType: "task" }),
    ]);

    // Cannot withdraw an already-applied operation -> 409
    const withdrawApplied = await authedFetch(
      app,
      app.scene.requester,
      `/api/v1/due-change-requests/${encodeURIComponent(op1Id)}/withdraw${wsQuery}`,
      { method: "POST", body: {} },
    );
    expect(withdrawApplied.status).toBe(409);

    // Record calendar reflection -> calendar: { status: "reflected", reference }
    const recorded = await commands.execute(
      {
        type: "record",
        commandId: `record-${op1Id}`,
        operationId: op1Id,
        input: {
          target: "calendar",
          status: "reflected",
          reference: "cal-evt-42",
        },
      },
      signal(),
    );
    expect(recorded.status).toBe("succeeded");
    expect(await getLatest(op1Id)).toMatchObject({
      status: "applied",
      calendar: { status: "reflected", reference: "cal-evt-42" },
    });

    // 2. rejected (even after close sets operation state to canceled)
    const op2Res = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      body: { requestedDueOn: "2027-02-20" },
    });
    const op2Id = (
      (await op2Res.json()) as { request: { operationId: string } }
    ).request.operationId;
    const req2Id = await createApprovalForOp(app, op2Id);
    await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(req2Id)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "reject", requestKey: "rk-2" } },
    );
    await commands.execute(
      {
        type: "close",
        commandId: `close-${op2Id}`,
        operationId: op2Id,
        input: { reason: "rejected" },
      },
      signal(),
    );
    expect((await getLatest(op2Id)).status).toBe("rejected");

    // 3. notApplied (approved, but task due date changed before apply)
    const op3Res = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      body: { requestedDueOn: "2027-02-28" },
    });
    const op3Id = (
      (await op3Res.json()) as { request: { operationId: string } }
    ).request.operationId;
    const req3Id = await createApprovalForOp(app, op3Id);
    const answer3 = await authedFetch(
      app,
      app.scene.approver,
      `/api/v1/approval-requests/${encodeURIComponent(req3Id)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "rk-3" } },
    );
    expect(answer3.status).toBe(200);
    expect((await getLatest(op3Id)).status).toBe("approved");
    const currentRec = await app.host.record(app.scene.tenantId);
    const edited = await app.host.edit({
      tenantId: app.scene.tenantId,
      actor: app.scene.requester,
      field: "subject",
      value: "2027-02-18",
      expectedRecordVersion: currentRec.recordVersion,
    });
    expect(edited.status).toBe("saved");
    const refused = await commands.execute(
      {
        type: "apply",
        commandId: `apply-${op3Id}`,
        operationId: op3Id,
        input: {},
      },
      signal(),
    );
    expect(refused).toMatchObject({ status: "refused", reason: "stale_subject" });
    expect(await app.host.record(app.scene.tenantId)).toMatchObject({
      subject: "2027-02-18", recordVersion: currentRec.recordVersion + 1,
    });
    expect((await getLatest(op3Id)).status).toBe("notApplied");

    // 4. expired (clock advances past dueAtMs + runExpiry + close)
    const op4Res = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      body: { requestedDueOn: "2027-03-05" },
    });
    const op4Id = (
      (await op4Res.json()) as { request: { operationId: string } }
    ).request.operationId;
    await createApprovalForOp(app, op4Id);
    app.host.clock.advance(app.scene.approvalMs + 1_000);
    await app.host.runExpiry();
    await commands.execute(
      {
        type: "close",
        commandId: `close-${op4Id}`,
        operationId: op4Id,
        input: { reason: "expired" },
      },
      signal(),
    );
    expect((await getLatest(op4Id)).status).toBe("expired");

    // 5. canceled (withdrawn by requester)
    const op5Res = await authedFetch(app, app.scene.requester, taskPath, {
      method: "POST",
      body: { requestedDueOn: "2027-03-10" },
    });
    const op5Id = (
      (await op5Res.json()) as { request: { operationId: string } }
    ).request.operationId;
    const w5 = await authedFetch(
      app,
      app.scene.requester,
      `/api/v1/due-change-requests/${encodeURIComponent(op5Id)}/withdraw${wsQuery}`,
      { method: "POST", body: { idempotencyKey: "w-5" } },
    );
    expect(w5.status).toBe(200);
    expect((await getLatest(op5Id)).status).toBe("canceled");

    // Verify newest-first ordering
    const allRes = await authedFetch(app, app.scene.requester, taskPath);
    const allItems = (
      (await allRes.json()) as { items: Array<{ operationId: string }> }
    ).items;
    expect(allItems[0]?.operationId).toBe(op5Id);
    expect(allItems[allItems.length - 1]?.operationId).toBe(op1Id);
  });
});
