import { describe, expect, it, vi } from "vitest";
import {
  createRealtimeUseCases,
  createSystemIdGenerator,
  type AppendOutboxEventInput,
  type Clock,
  type OutboxEventRecord,
  type TransactionRepositories,
  type UnitOfWork,
  type UserRecord,
} from "@prood/application";
import {
  createRetracedClient,
  createRetracedOutboxDispatcherFromEnv,
  formatProjectAuditGroupId,
  formatWorkspaceAuditGroupId,
  isAuditGroupAuthorized,
  isRetryableRetracedDispatchError,
  mapOutboxEventToRetraced,
  normalizeAuditGroupPrefix,
  resolveAuditScope,
  resolveAuthorizedAuditGroups,
  resolveRetracedEnvConfig,
  RetracedDispatchError,
  RETRACED_SEARCH_QUERY,
  SYSTEM_ENTRY_AUDIT_GROUP_ID,
  type RetracedEventNode,
  type RetracedFetch,
} from "@prood/integration-retraced";
import { createProodWorker } from "@prood/worker";
import type {
  EventId,
  OutboxId,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";

const WKS_A = "wks_01aaaaaaaaaaaaaaaaaaaaaa" as WorkspaceId;
const WKS_B = "wks_01bbbbbbbbbbbbbbbbbbbbbb" as WorkspaceId;
const PRJ_A = "prj_01aaaaaaaaaaaaaaaaaaaaaa" as ProjectId;
const PRJ_B = "prj_01bbbbbbbbbbbbbbbbbbbbbb" as ProjectId;
const USR_A = "usr_01aaaaaaaaaaaaaaaaaaaaaa" as UserId;
const USR_B = "usr_01bbbbbbbbbbbbbbbbbbbbbb" as UserId;
const TSK_A = "tsk_01aaaaaaaaaaaaaaaaaaaaaa" as TaskPublicId;
const OUT_A = "out_01aaaaaaaaaaaaaaaaaaaaaa" as OutboxId;
const EVT_A = "evt_01aaaaaaaaaaaaaaaaaaaaaa" as EventId;
const NOW_ISO = "2026-11-30T12:00:00.000Z";
const BASE_URL = "http://retraced.local/auditlog";
const PROJECT_ID = "proj-retraced";

type FetchCall = { url: string; init: RequestInit };

function makeEvent(
  overrides: Partial<OutboxEventRecord> = {},
): OutboxEventRecord {
  const payload = overrides.payload ?? {
    schemaVersion: 1,
    workspaceId: WKS_A,
    projectId: PRJ_A,
    actorUserId: USR_A,
  };
  return {
    id: OUT_A,
    eventId: EVT_A,
    schemaVersion: 1,
    workspaceId: WKS_A,
    projectId: PRJ_A,
    eventType: "task.created",
    action: "task.create",
    outcome: "succeeded",
    actorUserId: USR_A,
    actorType: "user",
    channel: "web",
    targetType: "task",
    targetId: TSK_A,
    reasonCode: null,
    payload,
    occurredAt: NOW_ISO,
    deliveryStatus: "pending",
    attempts: 1,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: NOW_ISO,
    deliveredAt: null,
    lastError: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFetchMock(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetchImpl: RetracedFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: RetracedFetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

function requestJsonBody(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

function makeNode(
  overrides: Partial<RetracedEventNode> = {},
): RetracedEventNode {
  return {
    id: "rte_1",
    action: "task.created",
    crud: "c",
    created: NOW_ISO,
    received: NOW_ISO,
    canonical_time: NOW_ISO,
    external_id: "evt_1",
    is_failure: false,
    is_anonymous: false,
    group: { id: formatWorkspaceAuditGroupId(WKS_A), name: formatWorkspaceAuditGroupId(WKS_A) },
    actor: { id: USR_A, name: USR_A, fields: [] },
    target: { id: TSK_A, name: TSK_A, type: "task" },
    fields: [{ key: "prood_event_id", value: "evt_1" }],
    ...overrides,
  };
}

function makeSearchResponse(
  nodes: RetracedEventNode[],
  options: { totalCount?: number; hasNextPage?: boolean } = {},
): unknown {
  return {
    data: {
      search: {
        totalCount: options.totalCount ?? nodes.length,
        pageInfo: {
          hasNextPage: options.hasNextPage ?? false,
          hasPreviousPage: false,
        },
        edges: nodes.map((node, index) => ({
          cursor: `cursor_${index + 1}`,
          node,
        })),
      },
    },
  };
}

async function captureDispatchError(
  promise: Promise<unknown>,
): Promise<RetracedDispatchError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RetracedDispatchError);
    return error as RetracedDispatchError;
  }
  throw new Error("Expected RetracedDispatchError to be thrown");
}

function createClient(fetchImpl: RetracedFetch, timeoutMs?: number) {
  return createRetracedClient({
    baseUrl: BASE_URL,
    projectId: PROJECT_ID,
    apiToken: "publisher-token",
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    fetch: fetchImpl,
  });
}

describe("Retraced audit scope and group mapping", () => {
  it("formats the three group levels", () => {
    expect(SYSTEM_ENTRY_AUDIT_GROUP_ID).toBe("sys:entry");
    expect(formatWorkspaceAuditGroupId("wks_a")).toBe("ws:wks_a");
    expect(formatProjectAuditGroupId("wks_a", "prj_a")).toBe(
      "ws:wks_a:prj:prj_a",
    );
    expect(resolveAuditScope(makeEvent())).toEqual({
      kind: "project",
      groupId: formatProjectAuditGroupId(WKS_A, PRJ_A),
    });
  });

  it("falls back to the workspace and system-entry groups", () => {
    expect(
      resolveAuditScope(
        makeEvent({
          projectId: null,
          payload: { workspaceId: WKS_A },
        }),
      ),
    ).toEqual({
      kind: "workspace",
      groupId: formatWorkspaceAuditGroupId(WKS_A),
    });

    expect(
      resolveAuditScope(
        makeEvent({
          workspaceId: null,
          projectId: null,
          payload: {},
        }),
      ),
    ).toEqual({ kind: "system_entry", groupId: "sys:entry" });
  });

  it("prefers the immutable payload snapshot after project FK nulling", () => {
    const event = makeEvent({
      workspaceId: null,
      projectId: null,
      payload: { workspaceId: WKS_A, projectId: PRJ_A },
    });
    const mapped = mapOutboxEventToRetraced(event);

    expect(resolveAuditScope(event)).toEqual({
      kind: "project",
      groupId: formatProjectAuditGroupId(WKS_A, PRJ_A),
    });
    expect(mapped.group).toEqual({
      id: formatProjectAuditGroupId(WKS_A, PRJ_A),
      name: formatProjectAuditGroupId(WKS_A, PRJ_A),
    });
    expect(mapped.fields.prood_workspace_id).toBe(WKS_A);
    expect(mapped.fields.prood_project_id).toBe(PRJ_A);
  });

  it("does not let a conflicting FK column override the snapshot", () => {
    const event = makeEvent({
      workspaceId: WKS_B,
      projectId: PRJ_B,
      payload: { workspaceId: WKS_A, projectId: PRJ_A },
    });
    const mapped = mapOutboxEventToRetraced(event);

    expect(mapped.group.id).toBe(
      formatProjectAuditGroupId(WKS_A, PRJ_A),
    );
    expect(mapped.fields.prood_workspace_id).toBe(WKS_A);
    expect(mapped.fields.prood_project_id).toBe(PRJ_A);
  });

  it("falls back to FK columns only when the snapshot values are blank", () => {
    const event = makeEvent({
      workspaceId: WKS_A,
      projectId: PRJ_A,
      payload: { workspaceId: "   ", projectId: "" },
    });
    expect(resolveAuditScope(event)).toEqual({
      kind: "project",
      groupId: formatProjectAuditGroupId(WKS_A, PRJ_A),
    });

    const workspaceOnly = makeEvent({
      workspaceId: WKS_A,
      projectId: null,
      payload: { workspaceId: null, projectId: null },
    });
    expect(resolveAuditScope(workspaceOnly)).toEqual({
      kind: "workspace",
      groupId: formatWorkspaceAuditGroupId(WKS_A),
    });
  });
});

describe("mapOutboxEventToRetraced", () => {
  it("maps the Retraced v1.13.1 publisher schema without extra payload data", () => {
    const mapped = mapOutboxEventToRetraced(makeEvent());

    expect(mapped).toMatchObject({
      action: "task.created",
      crud: "c",
      created: NOW_ISO,
      external_id: EVT_A,
      group: {
        id: formatProjectAuditGroupId(WKS_A, PRJ_A),
        name: formatProjectAuditGroupId(WKS_A, PRJ_A),
      },
      is_failure: false,
      is_anonymous: false,
      actor: {
        id: USR_A,
        name: USR_A,
        fields: { actor_type: "user", channel: "web" },
      },
      target: { id: TSK_A, type: "task", name: TSK_A },
    });
    expect(mapped.fields).toMatchObject({
      prood_event_id: EVT_A,
      prood_outbox_id: OUT_A,
      prood_schema_version: "1",
      prood_action: "task.create",
      prood_outcome: "succeeded",
      prood_channel: "web",
      prood_actor_type: "user",
      prood_target_type: "task",
      prood_scope_kind: "project",
      prood_workspace_id: WKS_A,
      prood_project_id: PRJ_A,
    });
    expect(
      Object.values(mapped.fields).every((value) => typeof value === "string"),
    ).toBe(true);
  });

  it("uses the outbox actor when the payload snapshot has no actor", () => {
    const mapped = mapOutboxEventToRetraced(
      makeEvent({
        payload: { workspaceId: WKS_A, projectId: PRJ_A },
        actorUserId: USR_B,
      }),
    );
    expect(mapped.actor?.id).toBe(USR_B);
    expect(mapped.is_anonymous).toBe(false);
  });

  it("omits actor and marks anonymous events", () => {
    const mapped = mapOutboxEventToRetraced(
      makeEvent({
        actorUserId: null,
        actorType: "anonymous",
        channel: "mcp",
        payload: {},
      }),
    );
    expect(mapped.actor).toBeUndefined();
    expect(mapped.is_anonymous).toBe(true);
  });

  it("identifies verified apps and keeps failed authentication anonymous", () => {
    const appId = createSystemIdGenerator().next("app");
    const base = { actorType: "system", actorUserId: null, channel: "api" } as const;
    const issued = mapOutboxEventToRetraced(makeEvent({
      ...base, eventType: "business_app.token.issued", targetType: "business_app", targetId: appId, payload: {},
    }));
    for (const eventType of ["task.created", "task.source.resolved", "task.source.deleted"]) {
      const event = makeEvent({ ...base, eventType, payload: { actorAppId: appId } });
      expect(mapOutboxEventToRetraced(event).actor?.id).toBe(appId);
    }
    expect(issued.actor?.id).toBe(appId);
    expect(issued.fields.prood_actor_type).toBe("app");
    const replay = mapOutboxEventToRetraced(makeEvent({
      ...base, eventType: "business_app.operation.succeeded",
      payload: { actorAppId: appId, replayed: true, reportedRequesterId: USR_A },
    }));
    expect(replay.actor?.id).toBe(appId);
    expect(replay.fields.prood_replayed).toBe("true");
    expect(JSON.stringify(replay)).not.toContain(USR_A);
    const denied = mapOutboxEventToRetraced(makeEvent({
      ...base, eventType: "business_app.access.denied", outcome: "denied", projectId: null,
      targetType: "project", targetId: PRJ_A, payload: { actorAppId: appId },
    }));
    expect(denied.actor).toMatchObject({ id: appId, fields: { actor_type: "app" } });
    expect(denied.group.id).toBe(formatWorkspaceAuditGroupId(WKS_A));
    expect(denied.is_failure).toBe(true);
    const rejected = mapOutboxEventToRetraced(makeEvent({
      ...base, actorType: "anonymous", eventType: "business_app.token.denied", outcome: "denied",
      targetType: "business_app", targetId: appId, payload: { actorAppId: appId },
    }));
    expect(rejected.actor).toBeUndefined();
    expect(rejected.is_anonymous).toBe(true);
    expect(mapOutboxEventToRetraced(makeEvent({ payload: { actorAppId: appId } })).actor?.id).toBe(USR_A);
  });

  it("uses a deterministic system actor for non-anonymous events without an actor id", () => {
    const mapped = mapOutboxEventToRetraced(
      makeEvent({
        actorUserId: null,
        actorType: "system",
        channel: "system",
        payload: {},
      }),
    );
    expect(mapped.actor).toEqual({
      id: "system:system",
      name: "system:system",
      fields: { actor_type: "system", channel: "system" },
    });
    expect(mapped.is_anonymous).toBe(false);
  });

  it("omits target for null or blank target ids", () => {
    expect(
      mapOutboxEventToRetraced(makeEvent({ targetId: null })).target,
    ).toBeUndefined();
    expect(
      mapOutboxEventToRetraced(makeEvent({ targetId: "   " })).target,
    ).toBeUndefined();
  });

  it("marks denied reads as failures with read CRUD", () => {
    const mapped = mapOutboxEventToRetraced(
      makeEvent({
        eventType: "task.read.denied",
        action: "task.read",
        outcome: "denied",
      }),
    );
    expect(mapped.crud).toBe("r");
    expect(mapped.is_failure).toBe(true);
  });

  it("classifies CRUD deterministically from action and event type", () => {
    const cases: Array<[string, string, string]> = [
      ["task.created", "task.create", "c"],
      ["task.updated", "task.update", "u"],
      ["task.moved", "task.move", "u"],
      ["task.deleted", "task.delete", "d"],
      ["task.copy.denied", "task.copy", "c"],
      ["workspace.invitation.accepted", "workspace.invitation.accept", "c"],
      ["workspace.member.removed", "workspace.member.remove", "d"],
      ["automation.rule.publish", "automation.publish", "u"],
      ["realtime.subscribe.denied", "realtime.subscribe", "r"],
      ["auth.failed", "auth.authenticate", "r"],
      ["workspace.member.added", "", "c"],
      ["project.created", "", "c"],
      ["workspace.member.removed", "", "d"],
    ];
    for (const [eventType, action, crud] of cases) {
      expect(
        mapOutboxEventToRetraced(makeEvent({ eventType, action })).crud,
      ).toBe(crud);
    }
  });

  it("extracts automation fields as strings and ignores non-scalars", () => {
    const mapped = mapOutboxEventToRetraced(
      makeEvent({
        eventType: "automation.applied",
        action: "automation.execute",
        channel: "automation",
        actorType: "user",
        targetType: "task",
        payload: {
          workspaceId: WKS_A,
          projectId: PRJ_A,
          rule: "rule-a",
          run: "run-1",
          revision: 3,
          delegate: USR_B,
          origin: USR_A,
          cause: EVT_A,
          parentRun: "run-parent",
          taskId: TSK_A,
        },
      }),
    );
    expect(mapped.fields).toMatchObject({
      "automation.rule": "rule-a",
      "automation.run": "run-1",
      "automation.revision": "3",
      "automation.delegate": USR_B,
      "automation.origin": USR_A,
      "automation.cause": EVT_A,
      "automation.parentRun": "run-parent",
      "automation.taskId": TSK_A,
    });

    const unsafe = mapOutboxEventToRetraced(
      makeEvent({
        eventType: "automation.applied",
        action: "automation.execute",
        channel: "automation",
        payload: {
          workspaceId: WKS_A,
          projectId: PRJ_A,
          rule: { nested: true },
          run: ["run"],
          revision: Number.NaN,
          delegate: "delegate-1",
        },
      }),
    );
    expect(unsafe.fields["automation.rule"]).toBeUndefined();
    expect(unsafe.fields["automation.run"]).toBeUndefined();
    expect(unsafe.fields["automation.revision"]).toBeUndefined();
    expect(unsafe.fields["automation.delegate"]).toBe("delegate-1");
  });

  it("derives automation rule/task context from the target type", () => {
    const ruleEvent = mapOutboxEventToRetraced(
      makeEvent({
        eventType: "automation.rule.publish",
        action: "automation.publish",
        channel: "automation",
        targetType: "rule",
        targetId: "rule-a",
        payload: {
          workspaceId: WKS_A,
          projectId: PRJ_A,
          delegate: USR_B,
          revision: 2,
          enabled: true,
        },
      }),
    );
    expect(ruleEvent.fields["automation.rule"]).toBe("rule-a");

    const appliedEvent = mapOutboxEventToRetraced(
      makeEvent({
        eventType: "automation.applied",
        action: "automation.execute",
        channel: "automation",
        targetType: "task",
        targetId: TSK_A,
        payload: {
          workspaceId: WKS_A,
          projectId: PRJ_A,
          rule: "rule-a",
          run: "run-1",
          revision: 2,
          cause: EVT_A,
          origin: USR_A,
        },
      }),
    );
    expect(appliedEvent.fields["automation.taskId"]).toBe(TSK_A);
  });

  it("maps auth.failed path/detail without dumping credentials or raw payload", () => {
    const mapped = mapOutboxEventToRetraced(
      makeEvent({
        workspaceId: null,
        projectId: null,
        eventType: "auth.failed",
        action: "auth.authenticate",
        outcome: "denied",
        actorUserId: null,
        actorType: "anonymous",
        targetType: "auth",
        targetId: "/mcp",
        reasonCode: "INVALID_TOKEN",
        payload: {
          path: "/mcp",
          detail: "token=super-secret-token",
          password: "hunter2",
          accessToken: "access-secret",
          note: "raw-payload-secret",
        },
      }),
    );

    expect(mapped.group.id).toBe("sys:entry");
    expect(mapped.fields["auth.path"]).toBe("/mcp");
    expect(mapped.fields["auth.detail"]).not.toContain("super-secret-token");
    expect(mapped.fields["auth.detail"]).toContain("[redacted]");
    expect(mapped.fields.prood_reason_code).toBe("INVALID_TOKEN");
    expect(mapped.actor).toBeUndefined();
    expect(mapped.is_anonymous).toBe(true);

    const serialized = JSON.stringify(mapped);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("access-secret");
    expect(serialized).not.toContain("raw-payload-secret");
    expect(serialized).not.toContain("super-secret-token");
  });

  it("redacts Bearer and Basic credentials inside Authorization headers completely", () => {
    const bearerEvent = mapOutboxEventToRetraced(
      makeEvent({
        workspaceId: null,
        projectId: null,
        eventType: "auth.failed",
        action: "auth.authenticate",
        outcome: "denied",
        actorUserId: null,
        actorType: "anonymous",
        payload: {
          path: "/api/v1/tasks",
          detail: "Authorization: Bearer top-secret-credential",
        },
      }),
    );
    expect(bearerEvent.fields["auth.detail"]).not.toContain(
      "top-secret-credential",
    );
    expect(bearerEvent.fields["auth.detail"]).toContain("[redacted]");

    const basicEvent = mapOutboxEventToRetraced(
      makeEvent({
        workspaceId: null,
        projectId: null,
        eventType: "auth.failed",
        action: "auth.authenticate",
        outcome: "denied",
        actorUserId: null,
        actorType: "anonymous",
        payload: {
          path: "/api/v1/tasks",
          detail: "Authorization: Basic dXNlcjpwYXNz",
        },
      }),
    );
    expect(basicEvent.fields["auth.detail"]).not.toContain("dXNlcjpwYXNz");
    expect(basicEvent.fields["auth.detail"]).toContain("[redacted]");
  });

  it("never emits the raw payload as a field", () => {
    const mapped = mapOutboxEventToRetraced(
      makeEvent({
        payload: {
          workspaceId: WKS_A,
          projectId: PRJ_A,
          title: "do-not-leak",
          nested: { secret: "nope" },
        },
      }),
    );
    const serialized = JSON.stringify(mapped);
    expect(serialized).not.toContain("do-not-leak");
    expect(serialized).not.toContain("nope");
  });
});

describe("Retraced HTTP client", () => {
  it("POSTs a valid publisher event and returns id/hash", async () => {
    const mapped = mapOutboxEventToRetraced(makeEvent());
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse({ id: "rte_event_1", hash: "sha256:abc" }, 201),
    );
    const client = createClient(fetchImpl);

    await expect(client.ingestEvent(mapped)).resolves.toEqual({
      id: "rte_event_1",
      hash: "sha256:abc",
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(
      `${BASE_URL}/publisher/v1/project/${encodeURIComponent(
        PROJECT_ID,
      )}/event`,
    );
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers).toEqual({
      Authorization: "token=publisher-token",
      "Content-Type": "application/json",
    });
    expect(requestJsonBody(call!)).toEqual(mapped);
  });

  it("encodes project ids in publisher paths", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse({ id: "id", hash: "hash" }),
    );
    const client = createRetracedClient({
      baseUrl: BASE_URL,
      projectId: "prj/a b",
      apiToken: "token",
      fetch: fetchImpl,
    });
    await client.ingestEvent(mapOutboxEventToRetraced(makeEvent()));
    expect(calls[0]?.url).toContain(
      "/publisher/v1/project/prj%2Fa%20b/event",
    );
  });

  it.each([
    [400, false],
    [401, false],
    [403, false],
    [404, false],
    [408, true],
    [429, true],
    [500, true],
    [502, true],
    [503, true],
  ])(
    "classifies HTTP %i as retryable=%s",
    async (status, retryable) => {
      const { fetchImpl } = createFetchMock(() =>
        jsonResponse({ error: "request rejected" }, status),
      );
      const error = await captureDispatchError(
        createClient(fetchImpl).ingestEvent(
          mapOutboxEventToRetraced(makeEvent()),
        ),
      );
      expect(error.statusCode).toBe(status);
      expect(error.retryable).toBe(retryable);
      expect(error.bodySummary).toContain("request rejected");
      expect(isRetryableRetracedDispatchError(error)).toBe(retryable);
    },
  );

  it("classifies network failures as retryable transport errors", async () => {
    const { fetchImpl } = createFetchMock(() => {
      throw new Error("ECONNREFUSED");
    });
    const error = await captureDispatchError(
      createClient(fetchImpl).ingestEvent(
        mapOutboxEventToRetraced(makeEvent()),
      ),
    );
    expect(error.retryable).toBe(true);
    expect(error.statusCode).toBeUndefined();
    expect(error.message).toContain("ECONNREFUSED");
  });

  it("times out a stalled request while the abort timer is armed", async () => {
    const { fetchImpl } = createFetchMock(
      () => new Promise<Response>(() => undefined),
    );
    const error = await captureDispatchError(
      createClient(fetchImpl, 20).ingestEvent(
        mapOutboxEventToRetraced(makeEvent()),
      ),
    );
    expect(error.retryable).toBe(true);
    expect(error.bodySummary).toContain("timeout");
    expect(error.message).toContain("timed out after 20ms");
  });

  it("keeps the timeout armed while reading a stalled response body", async () => {
    const stalledResponse = {
      ok: true,
      status: 200,
      text: () => new Promise<string>(() => undefined),
    } as unknown as Response;
    const { fetchImpl } = createFetchMock(() => stalledResponse);
    const error = await captureDispatchError(
      createClient(fetchImpl, 20).ingestEvent(
        mapOutboxEventToRetraced(makeEvent()),
      ),
    );
    expect(error.retryable).toBe(true);
    expect(error.message).toContain("timed out after 20ms");
  });

  it("builds an outbox dispatcher that maps and ingests each event", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse({ id: "rte_event_2", hash: "hash-2" }),
    );
    const dispatch = createClient(fetchImpl).createOutboxDispatcher();
    await dispatch(makeEvent());

    expect(calls).toHaveLength(1);
    expect(requestJsonBody(calls[0]!)).toMatchObject({
      action: "task.created",
      external_id: EVT_A,
      group: { id: formatProjectAuditGroupId(WKS_A, PRJ_A) },
    });
  });

  it("creates a viewer token with the publisher token and query parameters", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse({ token: "viewer-token-1" }, 201),
    );
    const client = createClient(fetchImpl);

    await expect(
      client.createViewerToken({
        groupId: formatProjectAuditGroupId(WKS_A, PRJ_A),
        actorId: USR_A,
        isAdmin: true,
        targetId: TSK_A,
        viewLogAction: "audit.log.view",
      }),
    ).resolves.toEqual({ token: "viewer-token-1" });

    const [call] = calls;
    const url = new URL(call!.url);
    expect(url.pathname).toBe(
      `/auditlog/publisher/v1/project/${encodeURIComponent(
        PROJECT_ID,
      )}/viewertoken`,
    );
    expect(url.searchParams.get("group_id")).toBe(
      formatProjectAuditGroupId(WKS_A, PRJ_A),
    );
    expect(url.searchParams.get("actor_id")).toBe(USR_A);
    expect(url.searchParams.get("is_admin")).toBe("true");
    expect(url.searchParams.get("target_id")).toBe(TSK_A);
    expect(url.searchParams.get("view_log_action")).toBe("audit.log.view");
    expect(call?.init.method).toBe("GET");
    expect(call?.init.headers).toEqual({
      Authorization: "token=publisher-token",
    });
  });

  it("exchanges a viewer token for a session token", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse({ project_id: "retraced-project", token: "session-token" }),
    );
    const client = createClient(fetchImpl);

    await expect(
      client.exchangeViewerSession("viewer-token-1"),
    ).resolves.toEqual({
      projectId: "retraced-project",
      token: "session-token",
    });

    const [call] = calls;
    expect(call?.url).toBe(`${BASE_URL}/viewer/v1/viewersession`);
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers).toEqual({
      "Content-Type": "application/json",
    });
    expect(requestJsonBody(call!)).toEqual({ token: "viewer-token-1" });
  });

  it("accepts camelCase projectId in viewer session responses", async () => {
    const { fetchImpl } = createFetchMock(() =>
      jsonResponse({ projectId: "retraced-project", token: "session-token" }),
    );
    await expect(
      createClient(fetchImpl).exchangeViewerSession("viewer-token-1"),
    ).resolves.toEqual({
      projectId: "retraced-project",
      token: "session-token",
    });
  });

  it("searches viewer events with the raw session token and skipViewLogEvent", async () => {
    const node = makeNode();
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse(makeSearchResponse([node], { hasNextPage: true })),
    );
    const client = createClient(fetchImpl);

    const result = await client.searchViewerEvents({
      sessionToken: "session-token-1",
      query: "action:task.created",
      first: 10,
      after: "cursor-0",
      skipViewLogEvent: true,
    });

    const [call] = calls;
    expect(call?.url).toBe(
      `${BASE_URL}/viewer/v1/graphql?skipViewLogEvent=true`,
    );
    expect(call?.init.headers).toEqual({
      Authorization: "session-token-1",
      "Content-Type": "application/json",
    });
    const body = requestJsonBody(call!);
    expect(body.query).toBe(RETRACED_SEARCH_QUERY);
    expect(body.variables).toEqual({
      query: "action:task.created",
      after: "cursor-0",
      first: 10,
    });
    expect(String(body.query)).toContain("canonical_time");
    expect(String(body.query)).toContain("external_id");
    expect(String(body.query)).toContain("pageInfo");
    expect(result.totalCount).toBe(1);
    expect(result.pageInfo).toEqual({
      hasNextPage: true,
      hasPreviousPage: false,
    });
    expect(result.edges[0]?.cursor).toBe("cursor_1");
    expect(result.edges[0]?.node).toEqual(node);
  });

  it("does not append skipViewLogEvent when it is not requested", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse(makeSearchResponse([])),
    );
    await createClient(fetchImpl).searchViewerEvents({
      sessionToken: "session-token-1",
      last: 5,
    });
    expect(calls[0]?.url).toBe(`${BASE_URL}/viewer/v1/graphql`);
  });

  it("normalizes Retraced v1.13.1 500 Invalid token viewer session errors to non-retryable 401", async () => {
    const { fetchImpl } = createFetchMock(() =>
      jsonResponse(
        { status: 500, error: "Invalid token", type: "Error" },
        500,
      ),
    );
    await expect(
      createClient(fetchImpl).searchViewerEvents({
        sessionToken: "expired-voucher",
        first: 10,
        skipViewLogEvent: true,
      }),
    ).rejects.toMatchObject({
      name: "RetracedDispatchError",
      statusCode: 401,
      retryable: false,
      bodySummary: "Invalid token",
    });

    const { fetchImpl: real500Fetch } = createFetchMock(() =>
      jsonResponse({ status: 500, error: "database unavailable" }, 500),
    );
    await expect(
      createClient(real500Fetch).searchViewerEvents({
        sessionToken: "valid-voucher",
        first: 10,
      }),
    ).rejects.toMatchObject({
      name: "RetracedDispatchError",
      statusCode: 500,
      retryable: true,
    });
  });

  it("revokes viewer sessions for a group and actor", async () => {
    const { fetchImpl, calls } = createFetchMock(
      () => new Response(null, { status: 200 }),
    );
    await createClient(fetchImpl).revokeViewerSessions({
      groupId: formatProjectAuditGroupId(WKS_A, PRJ_A),
      actorId: USR_A,
    });

    const [call] = calls;
    expect(call?.url).toBe(
      `${BASE_URL}/viewer/v1/project/${encodeURIComponent(
        PROJECT_ID,
      )}/group/${encodeURIComponent(
        formatProjectAuditGroupId(WKS_A, PRJ_A),
      )}/actor/${encodeURIComponent(USR_A)}/viewersessions`,
    );
    expect(call?.init.method).toBe("DELETE");
    expect(call?.init.headers).toEqual({
      Authorization: "token=publisher-token",
    });
  });

  it("searches publisher events with the publisher token", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse(makeSearchResponse([makeNode()])),
    );
    await createClient(fetchImpl).searchPublisherEvents({
      query: "action:task.created",
      last: 5,
      before: "cursor-9",
    });

    const [call] = calls;
    expect(call?.url).toBe(
      `${BASE_URL}/publisher/v1/project/${encodeURIComponent(
        PROJECT_ID,
      )}/graphql`,
    );
    expect(call?.init.headers).toEqual({
      Authorization: "token=publisher-token",
      "Content-Type": "application/json",
    });
    expect(requestJsonBody(call!).variables).toEqual({
      query: "action:task.created",
      before: "cursor-9",
      last: 5,
    });
  });

  it("filters Publisher GraphQL results to authorized groups and deduplicates external ids", async () => {
    const nodes = [
      makeNode({
        id: "rte_ws",
        external_id: "evt_ws",
        group: { id: formatWorkspaceAuditGroupId(WKS_A), name: "ws" },
      }),
      makeNode({
        id: "rte_prj",
        external_id: "evt_prj",
        group: {
          id: formatProjectAuditGroupId(WKS_A, PRJ_A),
          name: "prj",
        },
      }),
      makeNode({
        id: "rte_prj_dup",
        external_id: "evt_prj",
        group: {
          id: formatProjectAuditGroupId(WKS_A, PRJ_B),
          name: "prj",
        },
      }),
      makeNode({
        id: "rte_other_ws",
        external_id: "evt_other",
        group: { id: formatWorkspaceAuditGroupId(WKS_B), name: "other" },
      }),
      makeNode({
        id: "rte_sys",
        external_id: "evt_sys",
        group: { id: "sys:entry", name: "sys:entry" },
      }),
      makeNode({
        id: "rte_no_ext_1",
        external_id: null,
        group: {
          id: formatProjectAuditGroupId(WKS_A, PRJ_A),
          name: "prj",
        },
      }),
      makeNode({
        id: "rte_no_ext_2",
        external_id: null,
        group: {
          id: formatProjectAuditGroupId(WKS_A, PRJ_A),
          name: "prj",
        },
      }),
    ];
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse(makeSearchResponse(nodes)),
    );
    const result = await createClient(fetchImpl).queryAuthorizedEvents({
      allowedGroupIds: [formatWorkspaceAuditGroupId(WKS_A)],
      allowedWorkspacePrefix: `${formatWorkspaceAuditGroupId(WKS_A)}:prj:`,
      query: "action:task",
      limit: 50,
    });

    expect(requestJsonBody(calls[0]!).variables).toEqual({
      query: "action:task",
      first: 50,
    });
    expect(result.totalCount).toBe(4);
    expect(result.edges.map((edge) => edge.node.id)).toEqual([
      "rte_ws",
      "rte_prj",
      "rte_no_ext_1",
      "rte_no_ext_2",
    ]);

    const { fetchImpl: secondFetch } = createFetchMock(() =>
      jsonResponse(makeSearchResponse(nodes)),
    );
    const undeduplicated = await createClient(
      secondFetch,
    ).queryAuthorizedEvents({
      allowedGroupIds: [formatWorkspaceAuditGroupId(WKS_A)],
      allowedWorkspacePrefix: `${formatWorkspaceAuditGroupId(WKS_A)}:prj:`,
      deduplicateByExternalId: false,
    });
    expect(undeduplicated.totalCount).toBe(5);
  });

  it("paginates across unauthorized tenant pages so authorized events are not dropped", async () => {
    let page = 0;
    const { fetchImpl, calls } = createFetchMock(() => {
      page += 1;
      if (page === 1) {
        return jsonResponse(
          makeSearchResponse(
            [
              makeNode({
                id: "rte_other_ws",
                external_id: "evt_other_ws",
                group: { id: formatWorkspaceAuditGroupId(WKS_B), name: "ws-b" },
              }),
              makeNode({
                id: "rte_sys_entry",
                external_id: "evt_sys_entry",
                group: { id: SYSTEM_ENTRY_AUDIT_GROUP_ID, name: "sys:entry" },
              }),
            ],
            { hasNextPage: true },
          ),
        );
      }
      return jsonResponse(
        makeSearchResponse(
          [
            makeNode({
              id: "rte_ws_a_page2",
              external_id: "evt_ws_a_page2",
              group: {
                id: formatProjectAuditGroupId(WKS_A, PRJ_A),
                name: "prj-a",
              },
            }),
          ],
          { hasNextPage: false },
        ),
      );
    });

    const result = await createClient(fetchImpl).queryAuthorizedEvents({
      allowedGroupIds: [formatWorkspaceAuditGroupId(WKS_A)],
      allowedWorkspacePrefix: `${formatWorkspaceAuditGroupId(WKS_A)}:prj:`,
      limit: 1,
    });

    expect(calls).toHaveLength(2);
    expect(requestJsonBody(calls[1]!).variables).toEqual({
      first: 50,
      after: "cursor_2",
    });
    expect(result.totalCount).toBe(1);
    expect(result.nextCursor).toBeNull();
    expect(result.edges.map((edge) => edge.node.id)).toEqual([
      "rte_ws_a_page2",
    ]);
  });

  it("exposes nextCursor so a capped empty-filtered scan and mid-page limit cutoff can resume without rescanning", async () => {
    const pages = [
      {
        edges: [
          {
            cursor: "cur_p1_1",
            node: makeNode({
              id: "rte_other_1",
              external_id: "evt_other_1",
              group: { id: formatWorkspaceAuditGroupId(WKS_B), name: "ws-b" },
            }),
          },
          {
            cursor: "cur_p1_2",
            node: makeNode({
              id: "rte_other_2",
              external_id: "evt_other_2",
              group: { id: SYSTEM_ENTRY_AUDIT_GROUP_ID, name: "sys:entry" },
            }),
          },
        ],
        pageInfo: { hasNextPage: true, hasPreviousPage: false },
        totalCount: 4,
      },
      {
        edges: [
          {
            cursor: "cur_p2_1",
            node: makeNode({
              id: "rte_ws_a_1",
              external_id: "evt_ws_a_1",
              group: {
                id: formatProjectAuditGroupId(WKS_A, PRJ_A),
                name: "prj-a",
              },
            }),
          },
          {
            cursor: "cur_p2_2",
            node: makeNode({
              id: "rte_ws_a_2",
              external_id: "evt_ws_a_2",
              group: {
                id: formatProjectAuditGroupId(WKS_A, PRJ_A),
                name: "prj-a",
              },
            }),
          },
        ],
        pageInfo: { hasNextPage: false, hasPreviousPage: false },
        totalCount: 4,
      },
    ];

    const { fetchImpl, calls } = createFetchMock((_url, init) => {
      const vars = JSON.parse(String(init.body)).variables as {
        after?: string;
      };
      if (!vars.after) {
        return jsonResponse({ data: { search: pages[0] } });
      }
      if (vars.after === "cur_p1_2") {
        return jsonResponse({ data: { search: pages[1] } });
      }
      if (vars.after === "cur_p2_1") {
        return jsonResponse({
          data: {
            search: {
              edges: [pages[1]!.edges[1]!],
              pageInfo: { hasNextPage: false, hasPreviousPage: false },
              totalCount: 4,
            },
          },
        });
      }
      throw new Error(`Unexpected cursor: ${vars.after}`);
    });

    const client = createClient(fetchImpl);
    const scope = {
      allowedGroupIds: [formatWorkspaceAuditGroupId(WKS_A)],
      allowedWorkspacePrefix: `${formatWorkspaceAuditGroupId(WKS_A)}:prj:`,
    };

    // First call hits maxPages=1 on an unrelated-tenant page and must expose nextCursor.
    const firstBatch = await client.queryAuthorizedEvents({
      ...scope,
      limit: 1,
      maxPages: 1,
    });
    expect(firstBatch.edges).toEqual([]);
    expect(firstBatch.pageInfo.hasNextPage).toBe(true);
    expect(firstBatch.nextCursor).toEqual(expect.any(String));

    // Resuming from nextCursor reaches page 2, returns limit=1, and exposes the
    // emitted edge cursor so the remaining event on page 2 is not skipped.
    const secondBatch = await client.queryAuthorizedEvents({
      ...scope,
      limit: 1,
      maxPages: 1,
      cursor: firstBatch.nextCursor!,
    });
    expect(requestJsonBody(calls[1]!).variables).toEqual({
      first: 50,
      after: "cur_p1_2",
    });
    expect(secondBatch.edges.map((e) => e.node.id)).toEqual(["rte_ws_a_1"]);
    expect(secondBatch.pageInfo.hasNextPage).toBe(true);
    expect(secondBatch.nextCursor).toEqual(expect.any(String));

    // Final resume picks up the second authorized event and terminates cleanly.
    const thirdBatch = await client.queryAuthorizedEvents({
      ...scope,
      limit: 1,
      maxPages: 1,
      cursor: secondBatch.nextCursor!,
    });
    expect(requestJsonBody(calls[2]!).variables).toEqual({
      first: 50,
      after: "cur_p2_1",
    });
    expect(thirdBatch.edges.map((e) => e.node.id)).toEqual(["rte_ws_a_2"]);
    expect(thirdBatch.pageInfo.hasNextPage).toBe(false);
    expect(thirdBatch.nextCursor).toBeNull();
    expect(calls).toHaveLength(3);
  });

  it("preserves external_id deduplication and avoids rewinding over consumed duplicates across continuations", async () => {
    const allEdges = [
      {
        cursor: "cur_a1",
        node: makeNode({
          id: "rte_a1",
          external_id: "evt_dup_a",
          group: {
            id: formatProjectAuditGroupId(WKS_A, PRJ_A),
            name: "prj-a",
          },
        }),
      },
      {
        cursor: "cur_a2",
        node: makeNode({
          id: "rte_a2",
          external_id: "evt_dup_a",
          group: {
            id: formatProjectAuditGroupId(WKS_A, PRJ_A),
            name: "prj-a",
          },
        }),
      },
      {
        cursor: "cur_b1",
        node: makeNode({
          id: "rte_b1",
          external_id: "evt_unique_b",
          group: {
            id: formatProjectAuditGroupId(WKS_A, PRJ_A),
            name: "prj-a",
          },
        }),
      },
      {
        cursor: "cur_a3",
        node: makeNode({
          id: "rte_a3",
          external_id: "evt_dup_a",
          group: {
            id: formatProjectAuditGroupId(WKS_A, PRJ_A),
            name: "prj-a",
          },
        }),
      },
    ];

    const { fetchImpl, calls } = createFetchMock((_url, init) => {
      const vars = JSON.parse(String(init.body)).variables as {
        after?: string;
      };
      const startIndex = vars.after
        ? allEdges.findIndex((edge) => edge.cursor === vars.after) + 1
        : 0;
      return jsonResponse({
        data: {
          search: {
            edges: allEdges.slice(startIndex),
            pageInfo: { hasNextPage: false, hasPreviousPage: false },
            totalCount: allEdges.length,
          },
        },
      });
    });

    const client = createClient(fetchImpl);
    const scope = {
      allowedGroupIds: [formatWorkspaceAuditGroupId(WKS_A)],
      allowedWorkspacePrefix: `${formatWorkspaceAuditGroupId(WKS_A)}:prj:`,
    };

    // Call 1 emits A1, skips adjacent duplicate A2 (advancing cursor to cur_a2),
    // and stops before B1 because limit=1 is reached.
    const batch1 = await client.queryAuthorizedEvents({
      ...scope,
      limit: 1,
    });
    expect(batch1.edges.map((e) => e.node.id)).toEqual(["rte_a1"]);
    expect(batch1.pageInfo.hasNextPage).toBe(true);
    expect(batch1.nextCursor).toEqual(expect.any(String));

    // Call 2 resumes strictly after cur_a2 (not rewinding to cur_a1), emits B1,
    // and skips the non-adjacent duplicate A3 because seenExternalIds is preserved.
    const batch2 = await client.queryAuthorizedEvents({
      ...scope,
      limit: 1,
      cursor: batch1.nextCursor!,
    });
    expect(requestJsonBody(calls[1]!).variables).toEqual({
      first: 50,
      after: "cur_a2",
    });
    expect(batch2.edges.map((e) => e.node.id)).toEqual(["rte_b1"]);
    expect(batch2.pageInfo.hasNextPage).toBe(false);
    expect(batch2.nextCursor).toBeNull();
  });

  it("fails closed when no authorized group scope is provided", async () => {
    let called = false;
    const { fetchImpl } = createFetchMock(() => {
      called = true;
      return jsonResponse(makeSearchResponse([makeNode()]));
    });
    const result = await createClient(fetchImpl).queryAuthorizedEvents({});
    expect(called).toBe(false);
    expect(result).toEqual({
      totalCount: 0,
      pageInfo: { hasNextPage: false, hasPreviousPage: false },
      edges: [],
      nextCursor: null,
    });
  });
});

describe("resolveAuthorizedAuditGroups and group filters", () => {
  it("grants workspace admins the workspace group and project prefix only", () => {
    expect(
      resolveAuthorizedAuditGroups({
        role: "workspace_admin",
        workspaceId: WKS_A,
      }),
    ).toEqual({
      allowedGroupIds: [formatWorkspaceAuditGroupId(WKS_A)],
      allowedWorkspacePrefix: `${formatWorkspaceAuditGroupId(WKS_A)}:prj:`,
    });
    expect(
      resolveAuthorizedAuditGroups({
        role: "workspace_admin",
        workspaceId: WKS_A,
        includeSystemEntry: true,
      }).allowedGroupIds,
    ).toEqual([formatWorkspaceAuditGroupId(WKS_A)]);
  });

  it("grants project admins exact project groups and no prefix", () => {
    expect(
      resolveAuthorizedAuditGroups({
        role: "project_admin",
        workspaceId: WKS_A,
        projectIds: [PRJ_A, PRJ_A, PRJ_B],
        includeSystemEntry: true,
      }),
    ).toEqual({
      allowedGroupIds: [
        formatProjectAuditGroupId(WKS_A, PRJ_A),
        formatProjectAuditGroupId(WKS_A, PRJ_B),
      ],
    });
    expect(
      resolveAuthorizedAuditGroups({
        role: "project_admin",
        workspaceId: WKS_A,
        projectIds: [],
      }),
    ).toEqual({ allowedGroupIds: [] });
  });

  it("grants instance admins all workspace groups with optional system entry", () => {
    expect(resolveAuthorizedAuditGroups({ role: "instance_admin" })).toEqual({
      allowedGroupIds: [],
      allowedWorkspacePrefix: "ws:",
    });
    expect(
      resolveAuthorizedAuditGroups({
        role: "instance_admin",
        includeSystemEntry: true,
      }).allowedGroupIds,
    ).toEqual(["sys:entry"]);
  });

  it("rejects workspace-scoped roles without a workspace", () => {
    expect(() =>
      resolveAuthorizedAuditGroups({ role: "workspace_admin" }),
    ).toThrow(/workspaceId is required/);
    expect(() =>
      resolveAuthorizedAuditGroups({
        role: "project_admin",
        projectIds: [PRJ_A],
      }),
    ).toThrow(/workspaceId is required/);
  });

  it("normalizes prefixes without cross-workspace prefix collisions", () => {
    expect(normalizeAuditGroupPrefix("ws:wks_a")).toBe("ws:wks_a:");
    expect(normalizeAuditGroupPrefix("ws:wks_a:prj:")).toBe("ws:wks_a:prj:");
    expect(normalizeAuditGroupPrefix("ws:wks_a:prj:*")).toBe(
      "ws:wks_a:prj:",
    );
    expect(normalizeAuditGroupPrefix("sys:entry")).toBeNull();
    expect(normalizeAuditGroupPrefix("")).toBeNull();

    const scope = { allowedWorkspacePrefix: `ws:${WKS_A}:prj:` };
    expect(
      isAuditGroupAuthorized(formatProjectAuditGroupId(WKS_A, PRJ_A), scope),
    ).toBe(true);
    expect(isAuditGroupAuthorized(formatWorkspaceAuditGroupId(WKS_A), scope)).toBe(
      false,
    );
    expect(
      isAuditGroupAuthorized(
        formatProjectAuditGroupId(PRJ_A, PRJ_B),
        scope,
      ),
    ).toBe(false);
    expect(isAuditGroupAuthorized("sys:entry", scope)).toBe(false);
    expect(
      isAuditGroupAuthorized(
        `${formatWorkspaceAuditGroupId(WKS_A)}:prj`,
        scope,
      ),
    ).toBe(false);

    const workspaceScope = {
      allowedWorkspacePrefix: formatWorkspaceAuditGroupId(WKS_A),
    };
    expect(
      isAuditGroupAuthorized(
        formatWorkspaceAuditGroupId(WKS_A),
        workspaceScope,
      ),
    ).toBe(true);
    expect(
      isAuditGroupAuthorized(
        `${formatWorkspaceAuditGroupId(WKS_A)}0`,
        workspaceScope,
      ),
    ).toBe(false);
    expect(
      isAuditGroupAuthorized(
        formatProjectAuditGroupId(WKS_A, PRJ_A),
        workspaceScope,
      ),
    ).toBe(true);
  });
});

describe("Retraced environment wiring", () => {
  it("stays disabled when PROOD_RETRACED_URL is unset", () => {
    expect(resolveRetracedEnvConfig({})).toBeUndefined();
    expect(createRetracedOutboxDispatcherFromEnv({})).toBeUndefined();
  });

  it("requires project id and API token when the URL is set", () => {
    expect(() =>
      resolveRetracedEnvConfig({ PROOD_RETRACED_URL: BASE_URL }),
    ).toThrow(/PROOD_RETRACED_PROJECT_ID is required/);
    expect(() =>
      resolveRetracedEnvConfig({
        PROOD_RETRACED_URL: BASE_URL,
        PROOD_RETRACED_PROJECT_ID: PROJECT_ID,
      }),
    ).toThrow(/PROOD_RETRACED_API_TOKEN is required/);
  });

  it("validates PROOD_RETRACED_TIMEOUT_MS", () => {
    expect(() =>
      resolveRetracedEnvConfig({
        PROOD_RETRACED_URL: BASE_URL,
        PROOD_RETRACED_PROJECT_ID: PROJECT_ID,
        PROOD_RETRACED_API_TOKEN: "token",
        PROOD_RETRACED_TIMEOUT_MS: "not-a-number",
      }),
    ).toThrow(/PROOD_RETRACED_TIMEOUT_MS/);
  });

  it("builds a dispatcher that posts to the configured Retraced deployment", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse({ id: "rte_env", hash: "hash-env" }),
    );
    const dispatch = createRetracedOutboxDispatcherFromEnv(
      {
        PROOD_RETRACED_URL: BASE_URL,
        PROOD_RETRACED_PROJECT_ID: PROJECT_ID,
        PROOD_RETRACED_API_TOKEN: "env-token",
        PROOD_RETRACED_TIMEOUT_MS: "250",
      },
      fetchImpl,
    );
    expect(dispatch).toBeTypeOf("function");

    await dispatch!(makeEvent());
    expect(calls[0]?.url).toBe(
      `${BASE_URL}/publisher/v1/project/${encodeURIComponent(
        PROJECT_ID,
      )}/event`,
    );
    expect(calls[0]?.init.headers).toMatchObject({
      Authorization: "token=env-token",
    });
  });
});

describe("worker non-retryable Retraced failure handling", () => {
  function createWorkerHarness(event: OutboxEventRecord) {
    const markRetry = vi.fn(
      async (_input: {
        id: OutboxId;
        leaseOwner: string;
        nextAttemptAt: string;
        error: string;
        terminal?: boolean;
      }) => true,
    );
    const markDelivered = vi.fn(async () => true);
    let claimed = false;
    const claimNext = vi.fn(async () => {
      if (claimed) {
        return [];
      }
      claimed = true;
      return [event];
    });
    const repos = {
      outbox: { claimNext, markRetry, markDelivered },
    } as unknown as TransactionRepositories;
    const uow: UnitOfWork = {
      run: async (fn) => fn(repos),
    };
    return { uow, markRetry, markDelivered };
  }

  const fixedClock: Clock = { now: () => new Date(NOW_ISO) };

  it("marks a non-retryable Retraced failure terminal before maxOutboxAttempts", async () => {
    const { uow, markRetry, markDelivered } = createWorkerHarness(
      makeEvent({ attempts: 1 }),
    );
    const worker = createProodWorker({
      uow,
      clock: fixedClock,
      outboxDispatcher: async () => {
        throw new RetracedDispatchError("payload rejected", {
          retryable: false,
          statusCode: 400,
          bodySummary: "bad payload",
        });
      },
      maxOutboxAttempts: 5,
      retryBaseDelayMs: 1_000,
      onError: () => undefined,
    });

    await worker.runOutboxBatchOnce();

    expect(markDelivered).not.toHaveBeenCalled();
    expect(markRetry).toHaveBeenCalledTimes(1);
    const [retryInput] = markRetry.mock.calls[0]!;
    expect(retryInput.terminal).toBe(true);
    expect(retryInput.error).toBe("HTTP_400");
    expect(retryInput.nextAttemptAt).toBe(
      new Date(Date.parse(NOW_ISO) + 1_000).toISOString(),
    );
  });

  it("keeps retryable Retraced failures retryable below maxOutboxAttempts", async () => {
    const { uow, markRetry } = createWorkerHarness(
      makeEvent({ attempts: 1 }),
    );
    const worker = createProodWorker({
      uow,
      clock: fixedClock,
      outboxDispatcher: async () => {
        throw new RetracedDispatchError("retraced unavailable", {
          retryable: true,
          statusCode: 503,
          bodySummary: "unavailable",
        });
      },
      maxOutboxAttempts: 5,
      retryBaseDelayMs: 1_000,
      onError: () => undefined,
    });

    await worker.runOutboxBatchOnce();
    const [retryInput] = markRetry.mock.calls[0]!;
    expect(retryInput.terminal).toBe(false);
    expect(retryInput.error).toBe("HTTP_503");
  });

  it("still marks attempts at the maxOutboxAttempts limit terminal", async () => {
    const { uow, markRetry } = createWorkerHarness(
      makeEvent({ attempts: 5 }),
    );
    const worker = createProodWorker({
      uow,
      clock: fixedClock,
      outboxDispatcher: async () => {
        throw new RetracedDispatchError("temporary", {
          retryable: true,
          statusCode: 500,
        });
      },
      maxOutboxAttempts: 5,
      retryBaseDelayMs: 1_000,
      onError: () => undefined,
    });

    await worker.runOutboxBatchOnce();
    const [retryInput] = markRetry.mock.calls[0]!;
    expect(retryInput.terminal).toBe(true);
  });
});

describe("realtime subscribe denial outbox snapshot", () => {
  it("includes actorUserId in the denial payload", async () => {
    const actorUserId = USR_A;
    let appended: AppendOutboxEventInput | undefined;
    const user: UserRecord = {
      id: actorUserId,
      email: "actor@example.test",
      displayName: "Actor",
      disabledAt: null,
      isInstanceAdmin: false,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };
    const repos = {
      users: {
        findById: async (id: UserId) => (id === actorUserId ? user : null),
      },
      memberships: {
        findByWorkspaceAndUser: async () => null,
      },
      outbox: {
        append: async (input: AppendOutboxEventInput) => {
          appended = input;
          return {
            id: input.id,
            eventId: input.eventId,
            schemaVersion: input.schemaVersion,
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            eventType: input.eventType,
            action: input.action,
            outcome: input.outcome,
            actorUserId: input.actorUserId,
            actorType: input.actorType,
            channel: input.channel,
            targetType: input.targetType,
            targetId: input.targetId,
            reasonCode: input.reasonCode,
            payload: input.payload,
            occurredAt: input.occurredAt,
            deliveryStatus: "pending" as const,
            attempts: 0,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextAttemptAt: input.occurredAt,
            deliveredAt: null,
            lastError: null,
            createdAt: input.occurredAt,
          };
        },
      },
    } as unknown as TransactionRepositories;
    const uow: UnitOfWork = {
      run: async (fn) => fn(repos),
    };
    const realtime = createRealtimeUseCases({
      uow,
      clock: { now: () => new Date(NOW_ISO) },
      idGenerator: createSystemIdGenerator(),
    });

    const result = await realtime.openSubscription(
      { userId: actorUserId, actorType: "user", channel: "web" },
      WKS_A,
    );

    expect(result.ok).toBe(false);
    expect(appended?.eventType).toBe("realtime.subscribe.denied");
    expect(appended?.payload).toMatchObject({ actorUserId });
    expect(appended?.payload).not.toHaveProperty("workspaceId");
    expect(appended?.payload).not.toHaveProperty("projectId");
  });
});
