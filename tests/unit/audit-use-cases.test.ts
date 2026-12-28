import { describe, expect, it, vi } from "vitest";
import {
  MAX_AUDIT_SCAN_PAGES,
  createAuditUseCases,
  createSystemIdGenerator,
  serializeAuditEventsCsv,
  type AuditLogReaderPort,
  type AuditLogSearchResult,
  type AuthPort,
  type AuthSessionInfo,
  type OutboxEventRecord,
  type ProjectMembershipRecord,
  type ProjectRecord,
  type TransactionRepositories,
  type UnitOfWork,
  type UserRecord,
  type WorkspaceMembershipRecord,
  type WorkspaceRecord,
} from "@prood/application";
import type {
  AuditEventDto,
  AuditExportJsonPayload,
} from "@prood/contracts";
import type {
  AuditActorContext,
  MembershipId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  RETRACED_VIEWER_TOKEN_TTL_SECONDS,
  createRetracedAuditLogPort,
  createRetracedClient,
  formatProjectAuditGroupId,
  formatWorkspaceAuditGroupId,
  normalizeRetracedNodeToAuditEvent,
  type RetracedEventNode,
  type RetracedFetch,
} from "@prood/integration-retraced";
import {
  createApp,
  type AppDeps,
} from "@prood/server";

const WKS_A = "wks_01aaaaaaaaaaaaaaaaaaaaaaaa" as WorkspaceId;
const WKS_B = "wks_01bbbbbbbbbbbbbbbbbbbbbbbb" as WorkspaceId;
const WKS_MISSING = "wks_01ffffffffffffffffffffffff" as WorkspaceId;
const PRJ_PUBLIC = "prj_01aaaaaaaaaaaaaaaaaaaaaaaa" as ProjectId;
const PRJ_PRIVATE = "prj_01bbbbbbbbbbbbbbbbbbbbbbbb" as ProjectId;
const PRJ_ADMIN = "prj_01cccccccccccccccccccccccc" as ProjectId;
const PRJ_OTHER_WS = "prj_01dddddddddddddddddddddddd" as ProjectId;
const USR_ADMIN = "usr_01aaaaaaaaaaaaaaaaaaaaaaaa" as UserId;
const USR_PADMIN = "usr_01bbbbbbbbbbbbbbbbbbbbbbbb" as UserId;
const USR_VIEWER = "usr_01cccccccccccccccccccccccc" as UserId;
const USR_MEMBER = "usr_01dddddddddddddddddddddddd" as UserId;
const USR_OUTSIDER = "usr_01eeeeeeeeeeeeeeeeeeeeeeee" as UserId;
const NOW_ISO = "2026-11-30T12:00:00.000Z";
const RETRACED_BASE_URL = "http://retraced.local/auditlog";
const RETRACED_PROJECT_ID = "proj-retraced";

function actorFor(userId: UserId | null): AuditActorContext {
  return { userId, actorType: "user", channel: "web" };
}

function makeWorkspace(id: WorkspaceId, slug: string): WorkspaceRecord {
  return {
    id,
    slug,
    name: slug,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeUser(id: UserId, name: string): UserRecord {
  return {
    id,
    email: `${name.toLowerCase()}@example.com`,
    displayName: name,
    disabledAt: null,
    isInstanceAdmin: false,
    tokensValidAfter: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeProject(
  id: ProjectId,
  workspaceId: WorkspaceId,
  visibility: "workspace" | "private",
): ProjectRecord {
  return {
    id,
    workspaceId,
    kind: "general",
    visibility,
    name: id,
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeWorkspaceMembership(
  workspaceId: WorkspaceId,
  userId: UserId,
  role: "admin" | "member" | "viewer",
  index: number,
): WorkspaceMembershipRecord {
  return {
    id: `mbr_01aaaaaaaaaaaaaaaaaaaaa${index}` as MembershipId,
    workspaceId,
    userId,
    role,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeProjectMembership(
  projectId: ProjectId,
  userId: UserId,
  role: "admin" | "member" | "viewer",
  index: number,
): ProjectMembershipRecord {
  return {
    id: `mbr_01bbbbbbbbbbbbbbbbbbbbb${index}` as MembershipId,
    projectId,
    userId,
    role,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeAuditEvent(overrides: Partial<AuditEventDto> = {}): AuditEventDto {
  return {
    id: "rte_1",
    eventId: "evt_1",
    action: "task.created",
    crud: "c",
    occurredAt: NOW_ISO,
    receivedAt: NOW_ISO,
    outcome: "succeeded",
    channel: "web",
    actorId: USR_ADMIN,
    actorName: "Admin",
    actorType: "user",
    isAnonymous: false,
    targetType: "task",
    targetId: "tsk_01aaaaaaaaaaaaaaaaaaaaaaaa",
    reasonCode: null,
    scopeKind: "project",
    workspaceId: WKS_A,
    projectId: PRJ_PUBLIC,
    groupId: formatProjectAuditGroupId(WKS_A, PRJ_PUBLIC),
    fields: { prood_event_id: "evt_1", custom: "Value" },
    ...overrides,
  };
}

type ProjectSearchInput = Parameters<
  AuditLogReaderPort["searchProjectScope"]
>[0];
type WorkspaceSearchInput = Parameters<
  AuditLogReaderPort["searchWorkspaceScope"]
>[0];

function emptySearchResult(): AuditLogSearchResult {
  return { events: [], hasMore: false, nextCursor: null };
}

function createReader() {
  const projectSearch = vi.fn(
    async (_input: ProjectSearchInput): Promise<AuditLogSearchResult> =>
      emptySearchResult(),
  );
  const workspaceSearch = vi.fn(
    async (_input: WorkspaceSearchInput): Promise<AuditLogSearchResult> =>
      emptySearchResult(),
  );
  const reader: AuditLogReaderPort = {
    viewerTokenTtlSeconds: RETRACED_VIEWER_TOKEN_TTL_SECONDS,
    searchProjectScope: projectSearch,
    searchWorkspaceScope: workspaceSearch,
  };
  return { reader, projectSearch, workspaceSearch };
}

interface HarnessOptions {
  auditLog?: AuditLogReaderPort;
}

function createHarness(options: HarnessOptions = {}) {
  const workspaces = new Map<WorkspaceId, WorkspaceRecord>([
    [WKS_A, makeWorkspace(WKS_A, "alpha")],
    [WKS_B, makeWorkspace(WKS_B, "beta")],
  ]);
  const users = [
    makeUser(USR_ADMIN, "Admin"),
    makeUser(USR_PADMIN, "ProjectAdmin"),
    makeUser(USR_VIEWER, "Viewer"),
    makeUser(USR_MEMBER, "Member"),
    makeUser(USR_OUTSIDER, "Outsider"),
  ];
  const workspaceMemberships = [
    makeWorkspaceMembership(WKS_A, USR_ADMIN, "admin", 1),
    makeWorkspaceMembership(WKS_A, USR_PADMIN, "member", 2),
    makeWorkspaceMembership(WKS_A, USR_VIEWER, "viewer", 3),
    makeWorkspaceMembership(WKS_A, USR_MEMBER, "member", 4),
    makeWorkspaceMembership(WKS_B, USR_OUTSIDER, "admin", 5),
  ];
  const projects = [
    makeProject(PRJ_PUBLIC, WKS_A, "workspace"),
    makeProject(PRJ_PRIVATE, WKS_A, "private"),
    makeProject(PRJ_ADMIN, WKS_A, "private"),
    makeProject(PRJ_OTHER_WS, WKS_B, "workspace"),
  ];
  const projectMemberships = [
    makeProjectMembership(PRJ_ADMIN, USR_PADMIN, "admin", 1),
    makeProjectMembership(PRJ_PUBLIC, USR_PADMIN, "member", 2),
    makeProjectMembership(PRJ_OTHER_WS, USR_OUTSIDER, "admin", 3),
    // A workspace viewer is capped at viewer by domain effective-role rules,
    // even if a stale project membership row says admin.
    makeProjectMembership(PRJ_PRIVATE, USR_VIEWER, "admin", 4),
  ];
  const outboxEvents: OutboxEventRecord[] = [];
  const authSubjectToUserId = new Map<string, UserId>([
    ["ba_admin", USR_ADMIN],
    ["ba_padmin", USR_PADMIN],
    ["ba_viewer", USR_VIEWER],
    ["ba_member", USR_MEMBER],
    ["ba_outsider", USR_OUTSIDER],
  ]);

  const findUser = (id: UserId): UserRecord | null =>
    users.find((user) => user.id === id) ?? null;

  const repos = {
    workspaces: {
      findById: async (id: WorkspaceId) => workspaces.get(id) ?? null,
    },
    users: {
      findById: async (id: UserId) => findUser(id),
      findByAuthIdentity: async (
        _provider: string,
        subject: string,
      ): Promise<UserRecord | null> => {
        const userId = authSubjectToUserId.get(subject);
        return userId ? findUser(userId) : null;
      },
    },
    memberships: {
      findByWorkspaceAndUser: async (
        workspaceId: WorkspaceId,
        userId: UserId,
      ) =>
        workspaceMemberships.find(
          (membership) =>
            membership.workspaceId === workspaceId &&
            membership.userId === userId,
        ) ?? null,
    },
    projects: {
      listByWorkspace: async (workspaceId: WorkspaceId) =>
        projects.filter(
          (project) =>
            project.workspaceId === workspaceId && project.archivedAt === null,
        ),
      findById: async (id: ProjectId) =>
        projects.find((project) => project.id === id) ?? null,
      findMembership: async (projectId: ProjectId, userId: UserId) =>
        projectMemberships.find(
          (membership) =>
            membership.projectId === projectId &&
            membership.userId === userId,
        ) ?? null,
    },
    outbox: {
      append: async (input: Parameters<TransactionRepositories["outbox"]["append"]>[0]) => {
        const record: OutboxEventRecord = {
          ...input,
          deliveryStatus: "pending",
          attempts: 0,
          leaseOwner: null,
          leaseExpiresAt: null,
          nextAttemptAt: input.occurredAt,
          deliveredAt: null,
          lastError: null,
          createdAt: input.occurredAt,
        };
        outboxEvents.push(record);
        return record;
      },
      listByWorkspace: async () => [],
      listAll: async () => [],
    },
  } as unknown as TransactionRepositories;

  const uow: UnitOfWork = {
    run: (fn) => fn(repos),
    runReadOnly: (fn) => fn(repos),
  };

  const useCases = createAuditUseCases({
    uow,
    idGenerator: createSystemIdGenerator(),
    clock: { now: () => new Date(NOW_ISO) },
    ...(options.auditLog ? { auditLog: options.auditLog } : {}),
  });

  return {
    uow,
    useCases,
    outboxEvents,
    users,
    authSubjectToUserId,
  };
}

function makeSession(subject: string): AuthSessionInfo {
  return {
    sessionId: `ses_${subject}`,
    authProvider: "better-auth",
    authSubject: subject,
    email: `${subject}@example.com`,
    name: subject,
    expiresAt: "2026-12-01T00:00:00.000Z",
  };
}

function createAuthPort(): AuthPort {
  return {
    handler: async () => new Response("ok"),
    getSession: async (headers) => {
      const raw = headers.get("authorization");
      if (!raw?.startsWith("Bearer ")) {
        return null;
      }
      const subject = raw.slice("Bearer ".length).trim();
      return subject ? makeSession(subject) : null;
    },
  };
}

function createHttpApp(
  harness: ReturnType<typeof createHarness>,
  auditLog: AuditLogReaderPort,
): AppDeps {
  return {
    clock: { now: () => new Date(NOW_ISO) },
    dbHealth: { driver: "sqlite", ping: async () => ({ ok: true }) },
    auth: createAuthPort(),
    uow: harness.uow,
    idGenerator: createSystemIdGenerator(),
    auditLog,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeNode(overrides: Partial<RetracedEventNode> = {}): RetracedEventNode {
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
    group: {
      id: formatProjectAuditGroupId(WKS_A, PRJ_PUBLIC),
      name: formatProjectAuditGroupId(WKS_A, PRJ_PUBLIC),
    },
    actor: {
      id: USR_ADMIN,
      name: "Admin",
      fields: [
        { key: "channel", value: "web" },
        { key: "actor_type", value: "user" },
      ],
    },
    target: {
      id: "tsk_01aaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Task",
      type: "task",
    },
    fields: [
      { key: "prood_event_id", value: "evt_1" },
      { key: "prood_outcome", value: "succeeded" },
      { key: "prood_channel", value: "web" },
      { key: "prood_actor_type", value: "user" },
      { key: "prood_workspace_id", value: WKS_A },
      { key: "prood_project_id", value: PRJ_PUBLIC },
      { key: "prood_scope_kind", value: "project" },
    ],
    ...overrides,
  };
}

function makeSearchResponse(
  nodes: RetracedEventNode[],
  options: {
    hasNextPage?: boolean;
    hasPreviousPage?: boolean;
    cursors?: string[];
  } = {},
): unknown {
  return {
    data: {
      search: {
        totalCount: nodes.length,
        pageInfo: {
          hasNextPage: options.hasNextPage ?? false,
          hasPreviousPage: options.hasPreviousPage ?? false,
        },
        edges: nodes.map((node, index) => ({
          cursor: options.cursors?.[index] ?? `cursor_${index + 1}`,
          node,
        })),
      },
    },
  };
}

function createFetchMock(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetchImpl: RetracedFetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: RetracedFetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

function requestJsonBody(call: { init: RequestInit }): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

function makeRetracedClient(fetchImpl: RetracedFetch) {
  return createRetracedClient({
    baseUrl: RETRACED_BASE_URL,
    projectId: RETRACED_PROJECT_ID,
    apiToken: "publisher-token",
    fetch: fetchImpl,
  });
}

function expectOk<T>(
  result:
    | { ok: true; data: T }
    | { ok: false; status: number; code: string; messageKey: string },
): T {
  if (!result.ok) {
    throw new Error(
      `Expected ok result, received ${result.status} ${result.code} ${result.messageKey}`,
    );
  }
  return result.data;
}

describe("audit use case authorization matrix", () => {
  it("grants workspace admins all projects and workspace-wide visibility", async () => {
    const harness = createHarness({ auditLog: createReader().reader });
    const scope = expectOk(
      await harness.useCases.getAuditScope(actorFor(USR_ADMIN), WKS_A),
    );

    expect(scope.role).toBe("workspace_admin");
    expect(scope.canViewWorkspaceEvents).toBe(true);
    expect(scope.allowedProjects.map((project) => project.id)).toEqual([
      PRJ_PUBLIC,
      PRJ_PRIVATE,
      PRJ_ADMIN,
    ]);
    expect(scope.retracedConfigured).toBe(true);
    expect(scope.viewerTokenTtlSeconds).toBe(
      RETRACED_VIEWER_TOKEN_TTL_SECONDS,
    );
    expect(harness.outboxEvents).toHaveLength(0);
  });

  it("reports Retraced as unconfigured while keeping the 300 second TTL default", async () => {
    const harness = createHarness();
    const scope = expectOk(
      await harness.useCases.getAuditScope(actorFor(USR_ADMIN), WKS_A),
    );
    expect(scope.retracedConfigured).toBe(false);
    expect(scope.viewerTokenTtlSeconds).toBe(300);

    const search = await harness.useCases.searchAuditEvents(
      actorFor(USR_ADMIN),
      WKS_A,
      {},
    );
    expect(search.ok).toBe(false);
    if (search.ok) {
      throw new Error("unreachable");
    }
    expect(search.status).toBe(503);
    expect(search.code).toBe("SERVICE_UNAVAILABLE");
    expect(search.messageKey).toBe("error.auditNotConfigured");
  });

  it("limits project admins to projects where they hold the admin project role", async () => {
    const harness = createHarness({ auditLog: createReader().reader });
    const scope = expectOk(
      await harness.useCases.getAuditScope(actorFor(USR_PADMIN), WKS_A),
    );

    expect(scope.role).toBe("project_admin");
    expect(scope.canViewWorkspaceEvents).toBe(false);
    expect(scope.allowedProjects.map((project) => project.id)).toEqual([
      PRJ_ADMIN,
    ]);

    const denied = await harness.useCases.searchAuditEvents(
      actorFor(USR_PADMIN),
      WKS_A,
      {},
    );
    expect(denied.ok).toBe(false);
    if (denied.ok) {
      throw new Error("unreachable");
    }
    expect(denied.status).toBe(403);
    expect(denied.code).toBe("FORBIDDEN");
    expect(harness.outboxEvents.at(-1)).toMatchObject({
      eventType: "audit.read.denied",
      action: "audit.read",
      outcome: "denied",
      actorUserId: USR_PADMIN,
      reasonCode: "FORBIDDEN",
    });
  });

  it.each([
    ["viewer", USR_VIEWER],
    ["member", USR_MEMBER],
  ])("denies the %s workspace role", async (_label, userId) => {
    const harness = createHarness({ auditLog: createReader().reader });
    const result = await harness.useCases.getAuditScope(
      actorFor(userId),
      WKS_A,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("unreachable");
    }
    expect(result.status).toBe(403);
    expect(result.code).toBe("FORBIDDEN");
    expect(harness.outboxEvents.at(-1)).toMatchObject({
      eventType: "audit.read.denied",
      action: "audit.read",
      outcome: "denied",
      actorUserId: userId,
      workspaceId: WKS_A,
      reasonCode: "FORBIDDEN",
    });
  });

  it("denies non-members and unknown workspaces with 403 without leaking existence", async () => {
    const harness = createHarness({ auditLog: createReader().reader });

    const outsider = await harness.useCases.getAuditScope(
      actorFor(USR_OUTSIDER),
      WKS_A,
    );
    expect(outsider).toMatchObject({
      ok: false,
      status: 403,
      code: "FORBIDDEN",
    });
    expect(harness.outboxEvents.at(-1)).toMatchObject({
      eventType: "audit.read.denied",
      workspaceId: WKS_A,
      projectId: null,
    });

    const missing = await harness.useCases.getAuditScope(
      actorFor(USR_ADMIN),
      WKS_MISSING,
    );
    expect(missing).toMatchObject({
      ok: false,
      status: 403,
      code: "FORBIDDEN",
    });
    const missingEvent = harness.outboxEvents.at(-1);
    expect(missingEvent).toMatchObject({
      eventType: "audit.read.denied",
      workspaceId: null,
      projectId: null,
    });
    expect(missingEvent?.payload).not.toHaveProperty("workspaceId");
    expect(missingEvent?.payload).toMatchObject({
      requestedWorkspaceId: WKS_MISSING,
    });
  });

  it("returns indistinguishable 404s for disallowed projects and never calls the reader", async () => {
    const { reader, projectSearch } = createReader();
    const harness = createHarness({ auditLog: reader });

    for (const projectId of [
      PRJ_PUBLIC,
      PRJ_PRIVATE,
      PRJ_OTHER_WS,
      "prj_01eeeeeeeeeeeeeeeeeeeeeeee" as ProjectId,
    ]) {
      const result = await harness.useCases.searchAuditEvents(
        actorFor(USR_PADMIN),
        WKS_A,
        { projectId },
      );
      expect(result).toMatchObject({
        ok: false,
        status: 404,
        code: "NOT_FOUND",
      });
    }
    expect(projectSearch).not.toHaveBeenCalled();
    expect(harness.outboxEvents).toHaveLength(4);
    for (const event of harness.outboxEvents) {
      expect(event).toMatchObject({
        eventType: "audit.read.denied",
        action: "audit.read",
        outcome: "denied",
        reasonCode: "NOT_FOUND",
      });
    }
  });

  it("searches only the exact project group for a project admin", async () => {
    const { reader, projectSearch, workspaceSearch } = createReader();
    projectSearch.mockResolvedValue({
      events: [
        makeAuditEvent({
          projectId: PRJ_ADMIN,
          workspaceId: WKS_A,
          groupId: formatProjectAuditGroupId(WKS_A, PRJ_ADMIN),
        }),
      ],
      hasMore: false,
      nextCursor: null,
    });
    const harness = createHarness({ auditLog: reader });

    const result = expectOk(
      await harness.useCases.searchAuditEvents(
        actorFor(USR_PADMIN),
        WKS_A,
        { projectId: PRJ_ADMIN },
      ),
    );
    expect(result.events).toHaveLength(1);
    expect(result.scope).toEqual({
      workspaceId: WKS_A,
      projectId: PRJ_ADMIN,
      role: "project_admin",
    });
    expect(projectSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WKS_A,
        projectId: PRJ_ADMIN,
        actorUserId: USR_PADMIN,
        limit: 50,
      }),
    );
    expect(workspaceSearch).not.toHaveBeenCalled();
  });
});

describe("audit search filtering and defensive scope", () => {
  const webEvent = makeAuditEvent({
    id: "rte_web",
    eventId: "evt_web",
    action: "task.created",
    channel: "web",
    outcome: "succeeded",
    actorId: USR_ADMIN,
    targetId: "tsk_web",
    fields: { note: "a unique Needle value" },
  });
  const mcpDenied = makeAuditEvent({
    id: "rte_mcp",
    eventId: "evt_mcp",
    action: "task.read.denied",
    crud: "r",
    channel: "mcp",
    outcome: "denied",
    actorId: USR_PADMIN,
    targetId: "tsk_mcp",
    reasonCode: "FORBIDDEN",
    fields: { prood_channel: "mcp" },
  });
  const automationEvent = makeAuditEvent({
    id: "rte_auto",
    eventId: "evt_auto",
    action: "automation.applied",
    crud: "u",
    channel: "automation",
    outcome: "succeeded",
    actorId: USR_MEMBER,
    targetId: "tsk_auto",
    fields: { "automation.rule": "rule-1" },
  });
  const sysEntry = makeAuditEvent({
    id: "rte_sys",
    eventId: "evt_sys",
    action: "auth.failed",
    workspaceId: null,
    projectId: null,
    groupId: "sys:entry",
    scopeKind: "system_entry",
    channel: "web",
    outcome: "denied",
  });
  const otherWorkspace = makeAuditEvent({
    id: "rte_other_ws",
    eventId: "evt_other_ws",
    workspaceId: WKS_B,
    projectId: PRJ_OTHER_WS,
    groupId: formatProjectAuditGroupId(WKS_B, PRJ_OTHER_WS),
  });

  function harnessWithEvents() {
    const { reader, workspaceSearch } = createReader();
    workspaceSearch.mockResolvedValue({
      events: [
        webEvent,
        mcpDenied,
        automationEvent,
        sysEntry,
        otherWorkspace,
      ],
      hasMore: false,
      nextCursor: null,
    });
    return { harness: createHarness({ auditLog: reader }), workspaceSearch };
  }

  it.each([
    [{ channel: "mcp" }, ["rte_mcp"]],
    [{ outcome: "denied" }, ["rte_mcp"]],
    [{ action: "task.*" }, ["rte_web", "rte_mcp"]],
    [{ action: "task.created" }, ["rte_web"]],
    [{ actorId: USR_MEMBER }, ["rte_auto"]],
    [{ q: "NEEDLE" }, ["rte_web"]],
    [{ q: "tsk_mcp" }, ["rte_mcp"]],
  ])("applies application-side filter %o", async (query, expectedIds) => {
    const { harness } = harnessWithEvents();
    const result = expectOk(
      await harness.useCases.searchAuditEvents(
        actorFor(USR_ADMIN),
        WKS_A,
        query,
      ),
    );
    expect(result.events.map((event) => event.id)).toEqual(expectedIds);
    expect(result.events.map((event) => event.id)).not.toContain("rte_sys");
    expect(result.events.map((event) => event.id)).not.toContain(
      "rte_other_ws",
    );
  });

  it("builds a safe upstream query from action and actor filters and strips control characters", async () => {
    const { harness, workspaceSearch } = harnessWithEvents();
    expectOk(
      await harness.useCases.searchAuditEvents(
        actorFor(USR_ADMIN),
        WKS_A,
        {
          action: "task.*",
          actorId: USR_ADMIN,
          q: "hello\u0000world",
        },
      ),
    );
    expect(workspaceSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "action:task.* actor.id:usr_01aaaaaaaaaaaaaaaaaaaaaaaa",
      }),
    );

    workspaceSearch.mockClear();
    expectOk(
      await harness.useCases.searchAuditEvents(actorFor(USR_ADMIN), WKS_A, {
        q: "evt_01aaaaaaaaaaaaaaaaaaaaaaaa",
      }),
    );
    expect(workspaceSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "external_id:evt_01aaaaaaaaaaaaaaaaaaaaaaaa",
      }),
    );
  });

  it("scans at most ten pages and returns the pending continuation cursor", async () => {
    const { reader, workspaceSearch } = createReader();
    let page = 0;
    workspaceSearch.mockImplementation(async () => {
      page += 1;
      return {
        events: [sysEntry, otherWorkspace],
        hasMore: true,
        nextCursor: `cursor-${page}`,
      };
    });
    const harness = createHarness({ auditLog: reader });

    const result = expectOk(
      await harness.useCases.searchAuditEvents(actorFor(USR_ADMIN), WKS_A, {
        limit: 5,
      }),
    );
    expect(workspaceSearch).toHaveBeenCalledTimes(MAX_AUDIT_SCAN_PAGES);
    expect(result.events).toEqual([]);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe(`cursor-${MAX_AUDIT_SCAN_PAGES}`);
  });
});

describe("audit export", () => {
  function harnessWithExportEvents(events: AuditEventDto[], hasMore = false) {
    const { reader, workspaceSearch, projectSearch } = createReader();
    workspaceSearch.mockResolvedValue({
      events,
      hasMore,
      nextCursor: hasMore ? "next-cursor" : null,
    });
    projectSearch.mockResolvedValue({
      events,
      hasMore,
      nextCursor: hasMore ? "next-cursor" : null,
    });
    return { harness: createHarness({ auditLog: reader }), projectSearch };
  }

  it("exports JSON with the expected envelope and records audit.exported", async () => {
    const event = makeAuditEvent({ id: "rte_json" });
    const { harness } = harnessWithExportEvents([event]);

    const artifact = expectOk(
      await harness.useCases.exportAuditEvents(
        actorFor(USR_ADMIN),
        WKS_A,
        { format: "json" },
      ),
    );

    expect(artifact.contentType).toBe("application/json; charset=utf-8");
    expect(artifact.filename).toMatch(/^prood-audit-.*\.json$/);
    expect(artifact.truncated).toBe(false);
    const payload = JSON.parse(artifact.content) as AuditExportJsonPayload;
    expect(payload).toMatchObject({
      exportedAt: NOW_ISO,
      workspaceId: WKS_A,
      projectId: null,
      role: "workspace_admin",
      totalCount: 1,
      truncated: false,
      events: [event],
    });

    const exported = harness.outboxEvents.at(-1);
    expect(exported).toMatchObject({
      eventType: "audit.exported",
      action: "audit.export",
      outcome: "succeeded",
      actorUserId: USR_ADMIN,
      workspaceId: WKS_A,
      projectId: null,
    });
    expect(exported?.payload).toMatchObject({
      workspaceId: WKS_A,
      format: "json",
      count: 1,
      truncated: false,
    });
  });

  it("rejects an incomplete export when the reader repeats its cursor", async () => {
    const { harness } = harnessWithExportEvents([makeAuditEvent()], true);
    const result = await harness.useCases.exportAuditEvents(actorFor(USR_ADMIN), WKS_A, { format: "csv" });
    expect(result).toMatchObject({ ok: false, status: 502, code: "AUDIT_UNAVAILABLE" });
  });

  it("rejects partial exports and asks for narrower filters", async () => {
    const { harness } = harnessWithExportEvents([makeAuditEvent({ id: "rte_capped" })], true);
    for (const format of ["json", "csv"] as const) {
      const result = await harness.useCases.exportAuditEvents(actorFor(USR_ADMIN), WKS_A, { format, limit: 1 });
      expect(result).toMatchObject({ ok: false, status: 400, messageKey: "audit.refineExport" });
    }
  });

  it("exports RFC 4180 CSV and neutralizes spreadsheet formulas", async () => {
    const formulaEvent = makeAuditEvent({
      id: "=cmd",
      action: "=HYPERLINK(\"http://evil\")",
      actorName: "+1",
      targetId: "-1",
      reasonCode: "@SUM",
      fields: { note: "=SUM(A1:A2)" },
    });
    const { harness } = harnessWithExportEvents([formulaEvent]);

    const artifact = expectOk(
      await harness.useCases.exportAuditEvents(
        actorFor(USR_ADMIN),
        WKS_A,
        { format: "csv" },
      ),
    );

    expect(artifact.contentType).toBe("text/csv; charset=utf-8");
    expect(artifact.filename).toMatch(/^prood-audit-.*\.csv$/);
    expect(artifact.content.startsWith("\uFEFFid,eventId,action,crud,")).toBe(true);
    expect(artifact.content).toContain("\r\n");
    expect(artifact.content).toContain("'=cmd");
    expect(artifact.content).toContain("'=HYPERLINK");
    expect(artifact.content).toContain("'+1");
    expect(artifact.content).toContain("'-1");
    expect(artifact.content).toContain("'@SUM");
  });

  it("quotes commas, quotes, and newlines in CSV cells", () => {
    const csv = serializeAuditEventsCsv([
      makeAuditEvent({
        id: 'rte,"1"\n2',
        actorName: "\t=formula",
      }),
    ]);
    expect(csv).toContain('"rte,""1""\n2"');
    expect(csv).toContain("\"'\t=formula\"");
  });

  it("rejects unsupported formats without recording an export", async () => {
    const { harness } = harnessWithExportEvents([makeAuditEvent()]);
    const result = await harness.useCases.exportAuditEvents(
      actorFor(USR_ADMIN),
      WKS_A,
      { format: "xml" },
    );
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
    });
    expect(harness.outboxEvents).toHaveLength(0);
  });

  it("maps reader failures to AUDIT_UNAVAILABLE", async () => {
    const { reader, workspaceSearch } = createReader();
    workspaceSearch.mockRejectedValue(
      Object.assign(new Error("down"), {
        statusCode: 503,
        retryable: true,
      }),
    );
    const harness = createHarness({ auditLog: reader });
    const result = await harness.useCases.searchAuditEvents(
      actorFor(USR_ADMIN),
      WKS_A,
      {},
    );
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      code: "AUDIT_UNAVAILABLE",
      messageKey: "error.auditUnavailable",
    });
  });
});

describe("Retraced audit adapter", () => {
  it("normalizes Retraced nodes and keeps sys:entry tenantless", () => {
    const event = normalizeRetracedNodeToAuditEvent(
      makeNode({
        external_id: null,
        is_failure: true,
        fields: [
          { key: "prood_event_id", value: "evt_field" },
          { key: "prood_outcome", value: "denied" },
          { key: "prood_channel", value: "automation" },
          { key: "prood_actor_type", value: "agent" },
          { key: "prood_workspace_id", value: WKS_A },
          { key: "prood_project_id", value: PRJ_PUBLIC },
          { key: "prood_reason_code", value: "FORBIDDEN" },
          { key: "prood_scope_kind", value: "project" },
          { key: "extra", value: "value" },
        ],
      }),
    );

    expect(event).toMatchObject({
      id: "rte_1",
      eventId: "evt_field",
      action: "task.created",
      crud: "c",
      occurredAt: NOW_ISO,
      receivedAt: NOW_ISO,
      outcome: "denied",
      channel: "automation",
      actorId: USR_ADMIN,
      actorName: "Admin",
      actorType: "agent",
      isAnonymous: false,
      targetType: "task",
      targetId: "tsk_01aaaaaaaaaaaaaaaaaaaaaaaa",
      reasonCode: "FORBIDDEN",
      scopeKind: "project",
      workspaceId: WKS_A,
      projectId: PRJ_PUBLIC,
      groupId: formatProjectAuditGroupId(WKS_A, PRJ_PUBLIC),
    });
    expect(event.fields).toMatchObject({
      prood_event_id: "evt_field",
      extra: "value",
    });

    const sys = normalizeRetracedNodeToAuditEvent(
      makeNode({
        group: { id: "sys:entry", name: "sys:entry" },
        fields: [
          { key: "prood_workspace_id", value: WKS_A },
          { key: "prood_project_id", value: PRJ_PUBLIC },
        ],
      }),
    );
    expect(sys.workspaceId).toBeNull();
    expect(sys.projectId).toBeNull();
    expect(sys.scopeKind).toBe("system_entry");

    const workspaceNode = normalizeRetracedNodeToAuditEvent(
      makeNode({
        group: {
          id: formatWorkspaceAuditGroupId(WKS_A),
          name: formatWorkspaceAuditGroupId(WKS_A),
        },
        fields: [
          { key: "prood_workspace_id", value: WKS_A },
          { key: "prood_project_id", value: PRJ_PUBLIC },
          { key: "prood_scope_kind", value: "project" },
        ],
      }),
    );
    expect(workspaceNode.workspaceId).toBe(WKS_A);
    expect(workspaceNode.projectId).toBeNull();
    expect(workspaceNode.scopeKind).toBe("workspace");
  });

  it("uses ViewerToken -> ViewerSession -> viewer search for project scope and deduplicates external ids", async () => {
    const firstPageNodes = [
      makeNode({ id: "rte_a1", external_id: "evt_dup" }),
      makeNode({
        id: "rte_foreign",
        external_id: "evt_foreign",
        group: {
          id: formatWorkspaceAuditGroupId(WKS_B),
          name: formatWorkspaceAuditGroupId(WKS_B),
        },
      }),
      makeNode({ id: "rte_a2", external_id: "evt_dup" }),
    ];
    let viewerSearches = 0;
    const { fetchImpl, calls } = createFetchMock((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/viewertoken")) {
        return jsonResponse({ token: "viewer-token-1" }, 201);
      }
      if (path.endsWith("/viewer/v1/viewersession")) {
        return jsonResponse({ project_id: "retraced-project", token: "session-1" });
      }
      if (path.endsWith("/viewer/v1/graphql")) {
        viewerSearches += 1;
        if (viewerSearches === 1) {
          return jsonResponse(
            makeSearchResponse(firstPageNodes, {
              hasPreviousPage: true,
              cursors: ["cur_a1", "cur_foreign", "cur_a2"],
            }),
          );
        }
        const body = JSON.parse(String(init.body)) as {
          variables: { before?: string };
        };
        expect(body.variables.before).toBe("cur_a2");
        return jsonResponse(
          makeSearchResponse(
            [
              makeNode({ id: "rte_a3", external_id: "evt_dup" }),
              makeNode({ id: "rte_c1", external_id: "evt_c" }),
            ],
            { cursors: ["cur_a3", "cur_c1"] },
          ),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const adapter = createRetracedAuditLogPort(makeRetracedClient(fetchImpl));

    expect(adapter.viewerTokenTtlSeconds).toBe(
      RETRACED_VIEWER_TOKEN_TTL_SECONDS,
    );
    const first = await adapter.searchProjectScope({
      workspaceId: WKS_A,
      projectId: PRJ_PUBLIC,
      actorUserId: USR_ADMIN,
      query: "action:task.created",
      limit: 1,
    });

    expect(first.events.map((event) => event.id)).toEqual(["rte_a1"]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));

    const tokenUrl = new URL(calls[0]!.url);
    expect(tokenUrl.pathname).toBe(
      `/auditlog/publisher/v1/project/${encodeURIComponent(
        RETRACED_PROJECT_ID,
      )}/viewertoken`,
    );
    expect(tokenUrl.searchParams.get("group_id")).toBe(
      formatProjectAuditGroupId(WKS_A, PRJ_PUBLIC),
    );
    expect(tokenUrl.searchParams.get("actor_id")).toBe(USR_ADMIN);
    expect(tokenUrl.searchParams.get("is_admin")).toBe("false");

    const viewerBody = requestJsonBody(calls[2]!);
    expect(viewerBody.variables).toMatchObject({
      query: "action:task.created",
      last: 50,
    });
    expect(calls[2]!.init.headers).toMatchObject({
      Authorization: "session-1",
      "Content-Type": "application/json",
    });

    const second = await adapter.searchProjectScope({
      workspaceId: WKS_A,
      projectId: PRJ_PUBLIC,
      actorUserId: USR_ADMIN,
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.events.map((event) => event.id)).toEqual(["rte_c1"]);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  it("queries Publisher GraphQL with authorized workspace groups in descending order", async () => {
    const { fetchImpl, calls } = createFetchMock(() =>
      jsonResponse(
        makeSearchResponse([
          makeNode({
            id: "rte_ws",
            external_id: "evt_ws",
            group: {
              id: formatWorkspaceAuditGroupId(WKS_A),
              name: formatWorkspaceAuditGroupId(WKS_A),
            },
            fields: [
              { key: "prood_workspace_id", value: WKS_A },
              { key: "prood_scope_kind", value: "workspace" },
            ],
          }),
          makeNode({
            id: "rte_prj",
            external_id: "evt_prj",
            group: {
              id: formatProjectAuditGroupId(WKS_A, PRJ_PRIVATE),
              name: formatProjectAuditGroupId(WKS_A, PRJ_PRIVATE),
            },
            fields: [
              { key: "prood_workspace_id", value: WKS_A },
              { key: "prood_project_id", value: PRJ_PRIVATE },
              { key: "prood_scope_kind", value: "project" },
            ],
          }),
        ]),
      ),
    );
    const adapter = createRetracedAuditLogPort(makeRetracedClient(fetchImpl));

    const result = await adapter.searchWorkspaceScope({
      workspaceId: WKS_A,
      limit: 10,
    });

    expect(result.events.map((event) => event.id)).toEqual([
      "rte_ws",
      "rte_prj",
    ]);
    expect(result.events.map((event) => event.workspaceId)).toEqual([
      WKS_A,
      WKS_A,
    ]);
    expect(result.hasMore).toBe(false);
    const body = requestJsonBody(calls[0]!);
    expect(body.variables).toEqual({ last: 50 });
    expect(calls[0]!.url).toBe(
      `${RETRACED_BASE_URL}/publisher/v1/project/${encodeURIComponent(
        RETRACED_PROJECT_ID,
      )}/graphql`,
    );
  });

  it("revokes viewer sessions for the project group or the workspace group", async () => {
    const { fetchImpl, calls } = createFetchMock(
      () => new Response(null, { status: 200 }),
    );
    const adapter = createRetracedAuditLogPort(makeRetracedClient(fetchImpl));

    await adapter.revokeViewerSessions?.({
      workspaceId: WKS_A,
      projectId: PRJ_PUBLIC,
      actorUserId: USR_ADMIN,
    });
    await adapter.revokeViewerSessions?.({
      workspaceId: WKS_A,
      actorUserId: USR_ADMIN,
    });

    expect(calls[0]!.url).toContain(
      encodeURIComponent(formatProjectAuditGroupId(WKS_A, PRJ_PUBLIC)),
    );
    expect(calls[1]!.url).toContain(
      encodeURIComponent(formatWorkspaceAuditGroupId(WKS_A)),
    );
    expect(calls.every((call) => call.init.method === "DELETE")).toBe(true);
  });
});

describe("audit HTTP routes through createApp", () => {
  function httpHarness(options: HarnessOptions = {}) {
    const harness = createHarness(options);
    const reader = options.auditLog ?? createReader().reader;
    const app = createApp(createHttpApp(harness, reader));
    return { harness, app };
  }

  it("requires a session for scope, search, and export", async () => {
    const { app } = httpHarness({ auditLog: createReader().reader });
    for (const path of [
      `/api/v1/workspaces/${WKS_A}/audit/scope`,
      `/api/v1/workspaces/${WKS_A}/audit/events`,
      `/api/v1/workspaces/${WKS_A}/audit/export?format=json`,
    ]) {
      const response = await app.request(path);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("returns 403 for viewers and 404 for project admins requesting a private project", async () => {
    const { app } = httpHarness({ auditLog: createReader().reader });

    const viewerResponse = await app.request(
      `/api/v1/workspaces/${WKS_A}/audit/events`,
      { headers: { authorization: "Bearer ba_viewer" } },
    );
    expect(viewerResponse.status).toBe(403);
    expect(await viewerResponse.json()).toMatchObject({
      error: { code: "FORBIDDEN" },
    });

    const privateResponse = await app.request(
      `/api/v1/workspaces/${WKS_A}/audit/events?projectId=${PRJ_PUBLIC}`,
      { headers: { authorization: "Bearer ba_padmin" } },
    );
    expect(privateResponse.status).toBe(404);
    expect(await privateResponse.json()).toMatchObject({
      error: { code: "NOT_FOUND" },
    });
  });

  it("returns the resolved scope for workspace admins", async () => {
    const { app } = httpHarness({ auditLog: createReader().reader });
    const response = await app.request(
      `/api/v1/workspaces/${WKS_A}/audit/scope`,
      { headers: { authorization: "Bearer ba_admin" } },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      workspaceId: WKS_A,
      role: "workspace_admin",
      canViewWorkspaceEvents: true,
      retracedConfigured: true,
      viewerTokenTtlSeconds: 300,
    });
  });

  it("returns 403 and records a denial for a malformed workspace id", async () => {
    const { app, harness } = httpHarness({
      auditLog: createReader().reader,
    });
    const response = await app.request(
      "/api/v1/workspaces/not-a-workspace/audit/scope",
      { headers: { authorization: "Bearer ba_admin" } },
    );
    expect(response.status).toBe(403);
    expect(harness.outboxEvents.at(-1)).toMatchObject({
      eventType: "audit.read.denied",
      action: "audit.read",
      outcome: "denied",
      workspaceId: null,
      projectId: null,
    });
  });

  it("sets hardened attachment headers on CSV export", async () => {
    const { reader, workspaceSearch } = createReader();
    workspaceSearch.mockResolvedValue({
      events: [makeAuditEvent({ id: "rte_csv" })],
      hasMore: false,
      nextCursor: null,
    });
    const { app } = httpHarness({ auditLog: reader });

    const response = await app.request(
      `/api/v1/workspaces/${WKS_A}/audit/export?format=csv`,
      { headers: { authorization: "Bearer ba_admin" } },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="prood-audit-.*\.csv"$/,
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("rte_csv");
  });

  it("rejects an invalid export format with 400", async () => {
    const { app } = httpHarness({ auditLog: createReader().reader });
    const response = await app.request(
      `/api/v1/workspaces/${WKS_A}/audit/export?format=xml`,
      { headers: { authorization: "Bearer ba_admin" } },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });
  });
});
