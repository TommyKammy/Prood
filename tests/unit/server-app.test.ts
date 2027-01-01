import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { AuthPort, AuthSessionInfo, UnitOfWork } from "@prood/application";
import { CONTRACT_VERSION } from "@prood/contracts";
import { generateEntityId } from "@prood/domain";
import {
  createApp,
  mountWebShellAssets,
  resolveServerConfig,
  shutdownServerResources,
} from "@prood/server";

const SHELL_JS_SOURCE = `export const shell = "ready";\n${"console.log('shell');\n".repeat(64)}`;
const SHELL_CSS_SOURCE = `:root{--shell-bg:#fff}\n${".shell{display:block}\n".repeat(64)}`;
const CHUNK_JS_SOURCE = `export const settings = "settings";\n${"export const value = 1;\n".repeat(64)}`;

interface WebDistFixture {
  dir: string;
  contents: Map<string, string>;
}

function createWebDistFixture(): WebDistFixture {
  const dir = mkdtempSync(join(tmpdir(), "prood-web-shell-"));
  const contents = new Map<string, string>();
  const write = (relativePath: string, value: string) => {
    const fullPath = join(dir, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, value);
    contents.set(relativePath, value);
  };

  write(
    "index.html",
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/shell-ABC123.css" /></head><body><script type="module" src="/assets/shell-ABC123.js"></script></body></html>',
  );
  write("favicon.ico", "icon");
  write("automation.html", "<!doctype html><html><body>automation review</body></html>");
  write("studio.html", "<!doctype html><html><body>automation studio</body></html>");
  write("shell.js", "console.log('compat shell');");
  write("shell.css", "body{margin:0}");
  write("automation.js", "console.log('compat automation');");
  write("studio.js", "console.log('compat studio');");
  write("assets/shell-ABC123.js", SHELL_JS_SOURCE);
  write("assets/shell-ABC123.css", SHELL_CSS_SOURCE);
  write("chunks/settings-ABC123.js", CHUNK_JS_SOURCE);
  return { dir, contents };
}

function createAssetTestApp() {
  return createApp({
    clock: { now: () => new Date("2026-11-30T09:00:00.000Z") },
    dbHealth: { driver: "sqlite", ping: async () => ({ ok: true }) },
  });
}

describe("@prood/server Web-Standard app", () => {
  it.each([
    ["/", "index.html"],
    ["/oauth/consent", "index.html"],
    ["/oauth/consent/", "index.html"],
    ["/automation/studio", "index.html"],
    ["/automation/review", "automation.html"],
    ["/automation/review.js", "automation.js"],
    ["/automation/studio.js", "studio.js"],
    ["/shell.js", "shell.js"],
    ["/shell.css", "shell.css"],
    ["/favicon.ico", "favicon.ico"],
    ["/assets/:file", "assets/shell-ABC123.js"],
    ["/chunks/:file", "chunks/settings-ABC123.js"],
  ] as const)("serves public shell [%s]", async (route, file) => {
    const fixture = createWebDistFixture();
    const empty = mkdtempSync(join(tmpdir(), "prood-missing-shell-"));
    try {
      const app = createAssetTestApp();
      const missing = createAssetTestApp();
      mountWebShellAssets(app, fixture.dir);
      mountWebShellAssets(missing, empty);
      const hashed = route.includes(":file");
      const path = hashed ? "/" + file : route;
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(fixture.contents.get(file));
      const mime = file.endsWith(".html") ? "text/html" : file.endsWith(".js") ? "application/javascript" :
        file.endsWith(".css") ? "text/css" : "image/vnd.microsoft.icon";
      expect(response.headers.get("content-type")?.split(";")[0]).toBe(mime);
      expect(response.headers.get("cache-control")).toBe(hashed ? "public, max-age=31536000, immutable" :
        file === "favicon.ico" ? "public, max-age=86400" : "no-store");
      expect((await missing.request(path)).status).toBe(404);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it.each(["/automation", "/projects/:projectId/automation"])("redirects legacy shell [%s]", async route => {
    const dir = mkdtempSync(join(tmpdir(), "prood-redirect-"));
    try {
      const app = createAssetTestApp();
      mountWebShellAssets(app, dir);
      const id = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(1));
      const response = await app.request(route.replace(":projectId", id));
      expect(response.status).toBe(302);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("location")).toBe(route === "/automation" ?
        "/?view=automation" : `/?project=${id}&view=automation`);
      if (route.includes(":projectId")) {
        const invalid = await app.request("/projects/invalid/automation");
        expect(invalid.status).toBe(302);
        expect(invalid.headers.get("location")).toBe("/?view=automation");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles /healthz and /api/v1/health via Fetch Request/Response without Node HTTP", async () => {
    const app = createApp({
      clock: { now: () => new Date("2026-11-27T09:00:00.000Z") },
      dbHealth: {
        driver: "sqlite",
        ping: async () => ({ ok: true }),
      },
    });

    const healthzRes = await app.request("/healthz");
    expect(healthzRes.status).toBe(200);
    expect(await healthzRes.json()).toEqual({
      status: "ok",
      dbDriver: "sqlite",
    });

    const apiRes = await app.request("/api/v1/health");
    expect(apiRes.status).toBe(200);
    expect(await apiRes.json()).toEqual({
      contractVersion: CONTRACT_VERSION,
      status: "ok",
      dbDriver: "sqlite",
      locale: "en",
      timestamp: "2026-11-27T09:00:00.000Z",
    });
  });

  it("enforces auth on /api/v1/me and workspace membership checks via AuthPort", async () => {
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksB = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const usr1 = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const mbr1 = generateEntityId("mbr", 1_795_000_000_000, new Uint8Array(10).fill(4));

    const validSession: AuthSessionInfo = {
      sessionId: "sess_1",
      authProvider: "better-auth",
      authSubject: "ba_user_1",
      email: "alice@example.com",
      name: "Alice",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };

    const mockAuth: AuthPort = {
      handler: async () => new Response("ok"),
      getSession: async (headers) =>
        headers.get("authorization") === "Bearer valid" ? validSession : null,
    };

    const mockUow: UnitOfWork = {
      run: async (fn) =>
        fn({
          businessApps: {
            retryNotices: async () => false, readyApps: async () => [], claimDelivery: async () => null, canDeliver: async () => false, settleDelivery: async () => {},
            list: async () => [], save: async () => false, rotate: async () => {},
            updateSourceState: async () => "missing", integrationRows: async () => [], sourceTags: async () => new Map(), listTaskSources: async () => ({}), migrateSourceOrigin: async () => false,
            findOpenSource: async () => null, attachSource: async () => {},
            hasLegacyGuard: async () => false, findReceipt: async () => null, recordReceipt: async () => {},
            countAppRequest: async () => ({ appId: null, workspaceId: null, attempts: 1 }),
            exchange: async () => null, resolveToken: async () => null,
          },
          automation: {
            lockOperation: async () => {},
            routed: async () => [],
            members: async () => [],
            events: async () => [],
            aggregateTransition: async () => null,
            confirmed: async () => null,
            operationRun: async () => null,
            receipt: async () => null,
            record: async () => {},
            decide: async () => false,
            rules: async () => [],
            save: async () => false,
            enqueue: async () => {},
            claim: async () => null,
            confirm: async () => false,
            firstCheck: async () => false,
            intent: async () => null,
            lookup: async () => null,
          },
          schedules: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdForUpdate: async () => null,
            findByProjectAndName: async () => null,
            listByProject: async () => [],
            listEnabledByWorkspaceForUpdate: async () => [],
            updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            deleteById: async () => false,
            claimNextDueJob: async () => null,
            finishJobLease: async () => false,
            releaseJobLease: async () => false,
            insertRunSlotIfAbsent: async () => null,
            updateRunResult: async () => {},
            listRunsByJob: async () => [],
            getStats: async () => ({ oldestDueAgeSeconds: null, total: 0, enabled: 0, due: 0, leased: 0 }),
          },
          publishedRules: {
            lockForPublish: async () => {},
            insertIfAbsent: async () => null,
            findByWorkspaceAndKey: async () => null,
            findLatestByWorkspaceAndRuleId: async () => null,
            listByWorkspaceAndRuleId: async () => [],
          },
          workspaces: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async (id) =>
              id === wksA
                ? {
                    id: wksA,
                    slug: "alpha",
                    name: "Alpha",
                    createdAt: "2026-11-27T00:00:00.000Z",
                    updatedAt: "2026-11-27T00:00:00.000Z",
                  }
                : null,
            findBySlug: async () => null,
            updateName: async () => null,
          },
          workspaceSettings: {
            upsert: async () => {
              throw new Error("not implemented");
            },
            patch: async () => {
              throw new Error("not implemented");
            },
            findByWorkspaceId: async () => null,
          },
          users: {
            findById: async () => null,
            findByIds: async () => new Map(),
            findByEmail: async () => null,
            findByAuthIdentity: async () => ({
              id: usr1,
              email: "alice@example.com",
              displayName: "Alice",
              disabledAt: null,
              isInstanceAdmin: false,
              tokensValidAfter: null,
              createdAt: "2026-11-27T00:00:00.000Z",
              updatedAt: "2026-11-27T00:00:00.000Z",
            }),
            create: async () => {
              throw new Error("not implemented");
            },
            linkAuthIdentity: async () => {
              throw new Error("not implemented");
            },
            listAuthIdentitiesForUser: async () => [],
            setDisabled: async () => null,
            setTokensValidAfter: async () => null,
            setInstanceAdmin: async () => null,
            countActiveInstanceAdmins: async () => 0,
          },
          userUiPreferences: {
            personalLists: async () => [],
            savePersonalList: async () => false,
            findByUserId: async () => null,
            upsert: async () => {
              throw new Error("not implemented");
            },
          },
          memberships: {
            create: async () => {
              throw new Error("not implemented");
            },
            findByWorkspaceAndUser: async (wsId, userId) =>
              wsId === wksA && userId === usr1
                ? {
                    id: mbr1,
                    workspaceId: wksA,
                    userId: usr1,
                    role: "admin",
                    createdAt: "2026-11-27T00:00:00.000Z",
                    updatedAt: "2026-11-27T00:00:00.000Z",
                  }
                : null,
            listSummariesForUser: async () => [
              {
                membershipId: mbr1,
                workspaceId: wksA,
                workspaceSlug: "alpha",
                workspaceName: "Alpha",
                role: "admin",
              },
            ],
            deleteByWorkspaceAndUser: async () => false,
            listByWorkspace: async () => [],
            updateRole: async () => null,
            countActiveAdmins: async () => 0,
          },
          userFavorites: {
            setPositions: async () => {},
            listByUserAndWorkspace: async () => [],
            countByUserAndWorkspace: async () => 0,
            find: async () => null,
            upsert: async (input) => input,
            delete: async () => false,
          },
          userRecentItems: {
            listByUserAndWorkspace: async () => [],
            upsert: async (input) => input,
            pruneOldest: async () => 0,
          },
          projects: {
            readOverview: async () => null,
            saveOverview: async () => null,
            listSidebarOrder: async () => [],
            saveSidebarOrder: async () => {},
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdForUpdate: async () => null,
            findByIdIncludingLifecycle: async () => null,
            lockForTaskWrite: async () => false,
            updateKind: async () => null,
            update: async () => null,
            listByWorkspace: async () => [],
            upsertMembership: async () => {
              throw new Error("not implemented");
            },
            findMembership: async () => null,
            deleteMembership: async () => false,
            listMemberships: async () => [],
            deleteMembershipsForUserInWorkspace: async () => 0,
          },
          statuses: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            listByProject: async () => [],
            update: async () => null,
            deleteById: async () => false,
          },
          sections: {
            listByProject: async () => [],
            findById: async () => null,
            countActiveByProject: async () => 0,
            create: async () => {
              throw new Error("not implemented");
            },
            update: async () => null,
            updateSortOrder: async () => null,
            bulkUpdateSortOrders: async () => {},
            softDelete: async () => false,
          },
          projectViewTabs: {
            readLayouts: async () => ({ revision: "0.0", shared: null, personal: null }),
            saveLayout: async () => {},
            listByProject: async () => [],
            findById: async () => null,
            create: async () => {
              throw new Error("not implemented");
            },
            updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            clearDefaultForProject: async () => 0,
            reorderPositions: async () => {},
            deleteWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
          },
          tasks: {
            listTaskMemberships: async () => [],
            changePlacementSection: async () => false,
            listPlacements: async () => [],
            addPlacement: async () => false,
            removePlacement: async () => false,
            listPersonalPriorities: async () => new Map(),
            setPersonalPriority: async () => {},
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdIncludingDeleted: async () => null,
            findByIds: async () => [],
            lockByIdsForUpdate: async () => [],
            listByProject: async () => [],
            listTopLevelByProject: async () => [],
            findAdjacentSortOrder: async () => null,
            listFilteredByProject: async () => [],
            listSubtasks: async () => [],
            listSubtasksByParentIds: async () => [],
            searchDetailMatches: async () => [],
            searchInWorkspace: async () => [],
            listSimilarTaskCandidates: async () => [],
            update: async () => null,
            updateSortOrder: async () => null,
            bulkUpdateSortOrders: async () => {},
            clearParentTaskIds: async () => {},
            clearSectionIds: async () => {},
            updateSectionForTaskIds: async () => {},
            reassignSectionForProject: async () => 0,
            updateStatusForTaskIds: async () => {},
            replaceStatusInProject: async () => {},
            softDeleteSubtree: async () => 0,
            listDeletedByWorkspace: async () => [],
            listSubtreeIdsIncludingDeleted: async (id) => [id],
            restoreByIds: async () => 0,
            purgeByIds: async () => 0,
            deleteById: async () => false,
          },
          dashboard: {
            aggregateProjectTasks: async () => ({
              totalTasks: 0,
              openTasks: 0,
              completedTasks: 0,
              statusCounts: [],
              dueBucketCounts: {
                overdue: 0,
                today: 0,
                next_7_days: 0,
                later: 0,
                none: 0,
              },
              assigneeCounts: [],
            }),
            findLayout: async () => null,
            upsertLayout: async () => {
              throw new Error("not implemented");
            },
            deleteLayout: async () => false,
          },
          issueKeys: {
            createNamespace: async () => {
              throw new Error("not implemented");
            },
            findNamespaceByProjectId: async () => null,
            findNamespaceByProjectIdForUpdate: async () => null,
            findNamespacesByProjectIds: async () => [],
            updateNamespace: async () => null,
            listPrefixesByNamespace: async () => [],
            listPrefixesByNamespaceIds: async () => [],
            findPrefixOwner: async () => null,
            findProjectIdByWorkspacePrefix: async () => null,
            findProjectIdsByWorkspacesAndPrefix: async () => [],
            findTaskIdByWorkspaceKey: async () => null,
            findTaskIdsByWorkspacesAndKey: async () => [],
            reservePrefix: async () => null,
            initCounter: async () => {},
            allocateNextNumber: async () => 1,
            createTaskKeys: async () => {},
            findByTaskId: async () => null,
            findByTaskIds: async () => new Map(),
          },
          outbox: {
            append: async () => {
              throw new Error("not implemented");
            },
            listByWorkspace: async () => [],
            listAll: async () => [],
          },
          idempotency: {
            findByKey: async () => null,
            createIfAbsent: async () => null,
          },
          realtimeEvents: {
            append: async () => {
              throw new Error("not implemented");
            },
            readSnapshotState: async () => ({
              driver: "sqlite",
              xmin: "0",
              xmax: "0",
              maxSeq: 0,
              activeXips: [],
              retention: {
                prunedThroughTxid: "0",
                prunedThroughSeq: 0,
                epoch: "epc_01test00000000000000000001",
              },
            }),
            listAfterPosition: async () => ({
              snapshot: {
                driver: "sqlite",
                xmin: "0",
                xmax: "0",
                maxSeq: 0,
                activeXips: [],
                retention: {
                  prunedThroughTxid: "0",
                  prunedThroughSeq: 0,
                  epoch: "epc_01test00000000000000000001",
                },
              },
              events: [],
            }),
            prune: async () => ({
              deletedCount: 0,
              prunedThroughTxid: "0",
              prunedThroughSeq: 0,
            }),
            rotateEpoch: async () => {},
          },
          instanceSettings: {
            mcpPolicy: async () => ({ enabled: false, clients: [] }),
            setMcpClients: async () => {},
            setMcpEnabled: async () => {},
            get: async () => ({
              signupMode: "invite_only",
              allowedDomains: [],
              updatedAt: "1970-01-01T00:00:00.000Z",
            }),
            update: async () => {
              throw new Error("not implemented");
            },
          },
          bootstrapTokens: {
            create: async () => {
              throw new Error("not implemented");
            },
            findByHash: async () => null,
            consumeByHash: async () => null,
          },
          workspaceInvitations: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByHash: async () => null,
            listByWorkspace: async () => [],
            revokeById: async () => null,
            consumeById: async () => null,
          },
          passwordResetTokens: {
            create: async () => {
              throw new Error("not implemented");
            },
            findByHash: async () => null,
            revokeUnusedForUser: async () => 0,
            consumeById: async () => null,
          },
          attachments: {
            createUploading: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByStorageKey: async () => null,
            listReadyByOwner: async () => [],
            listByProject: async () => [],
            markReadyFromUploading: async () => null,
            markDeletingFromUploading: async () => null,
            markDeletingFromDeletedReady: async () => null,
            softDelete: async () => ({ ok: false, reason: "NOT_FOUND" }),
            restore: async () => ({ ok: false, reason: "NOT_FOUND" }),
            markDeletingByOwners: async () => 0,
            listExpiredUploading: async () => [],
            listExpiredDeletedReady: async () => [],
            listDeleting: async () => [],
            deleteDeletingRow: async () => false,
          },
          notes: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIds: async () => [],
            listVisible: async () => [],
            searchVisible: async () => [],
            updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            softDelete: async () => ({ ok: false, reason: "NOT_FOUND" }),
            createRevision: async () => {
              throw new Error("not implemented");
            },
            listRevisions: async () => [],
            findRevisionById: async () => null,
            listDeletedByWorkspace: async () => [],
            restoreById: async () => null,
            purgeById: async () => false,
          },
          taskComments: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            listByTask: async () => [],
            updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            softDelete: async () => ({ ok: false, reason: "NOT_FOUND" }),
          },
          taskTimeline: {
            listActivity: async () => [],
            bookmarkCommentVersion: async () => null,
            readBookmark: async () => null,
            writeBookmark: async () => false,
            deletedVersions: async () => [],
            summarize: async () => [],
            readWindow: async () => ({ comments: [], events: [] }),
            createCursor: async () => {
              throw new Error("not implemented");
            },
            findCursorByToken: async () => null,
            deleteExpiredCursors: async () => 0,
            findSubmission: async () => null,
            createSubmissionIfAbsent: async () => true,
          },
          taskApprovals: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdForUpdate: async () => null,
            listByTask: async () => [],
            listByWorkspace: async () => [],
            latestStatusByTaskIds: async () => new Map(),
            decideWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            cancelWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
          },
          approvalPolicies: {
            upsert: async () => {
              throw new Error("not implemented");
            },
            findByWorkspaceAndId: async () => null,
            updateApprovers: async () => null,
          },
          approvalOperations: {
            create: async () => {
              throw new Error("not implemented");
            },
            findByWorkspaceAndId: async () => null,
            findByWorkspaceAndIdForUpdate: async () => null,
            updateState: async () => null,
            listByTask: async () => [],
            listByWorkspaceAndType: async () => [],
            setSnapshotRef: async () => {},
            createChanges: async () => [],
            listChangesByOperation: async () => [],
            findCommandResult: async () => null,
            saveCommandResult: async () => {
              throw new Error("not implemented");
            },
            listBusinessOutboxEvents: async () => [],
          },
          workflowApprovals: {
            create: async () => {
              throw new Error("not implemented");
            },
            findByWorkspaceAndId: async () => null,
            findProgressSnapshot: async () => null,
            lockByWorkspaceAndId: async () => null,
            findByCreateKey: async () => null,
            findByOperationStep: async () => null,
            listAssignees: async () => [],
            replaceAssigneeInPlace: async () => false,
            findAnswerByKey: async () => null,
            findAnswerByApprovalAndActor: async () => null,
            findAnswerByApprovalAndSlot: async () => null,
            listAnswers: async () => [],
            createAnswer: async () => {
              throw new Error("not implemented");
            },
            findReassignmentByKey: async () => null,
            createReassignment: async () => {
              throw new Error("not implemented");
            },
            listReassignments: async () => [],
            findDelegationByKey: async () => null,
            findDelegationByWorkspaceAndId: async () => null,
            findDelegationByWorkspaceAndIdForUpdate: async () => null,
            listDelegationsForUser: async () => [],
            createDelegation: async () => {
              throw new Error("not implemented");
            },
            revokeDelegation: async () => null,
            hasActiveDelegation: async () => false,
            listPendingDueForUpdate: async () => [],
            markTerminal: async () => null,
            createReceipt: async () => {
              throw new Error("not implemented");
            },
            findReceiptByWorkspaceAndApproval: async () => null,
            listDecisionOutboxEvents: async () => [],
            listPendingAssignedForUser: async () => [],
            listPendingDelegatedForUser: async () => [],
            listPendingForWorkspace: async () => [],
            listByOperation: async () => [],
            createSnapshot: async () => {
              throw new Error("not implemented");
            },
            findSnapshotByWorkspaceAndId: async () => null,
            linkSnapshotToApproval: async () => {},
          },
          workflowDeliveries: {
            findConfirmedRunPayload: async () => null,
            enqueue: async () => {
              throw new Error("not implemented");
            },
            claimNext: async () => null,
            confirm: async () => false,
          },
          workflowCommands: {
            findResult: async () => null,
            saveResult: async () => {
              throw new Error("not implemented");
            },
            listResultsByOperation: async () => [],
            createReflection: async () => {
              throw new Error("not implemented");
            },
            listReflections: async () => [],
          },
          inboxItems: {
            create: async () => {
              throw new Error("not implemented");
            },
            createIfAbsent: async () => null,
            findById: async () => null,
            listByRecipient: async () => [],
            countUnread: async () => 0,
            updateState: async () => null,
            markAllRead: async () => 0,
            markReadByIds: async () => 0,
            clearBodyPreviewByCommentId: async () => 0,
            updateBodyPreviewByCommentId: async () => 0,
            clearBodyPreviewByMessageId: async () => 0,
            updateBodyPreviewByMessageId: async () => 0,
            clearBodyPreviewByReplyId: async () => 0,
            updateBodyPreviewByReplyId: async () => 0,
            updateTitleByMessageId: async () => 0,
          },
          taskFollowers: {
            listByTask: async () => [],
            find: async () => null,
            autoFollowIfAbsent: async () => false,
            upsertFollow: async () => {
              throw new Error("not implemented");
            },
            setUnfollowed: async () => {},
            listFollowingUserIdsByTask: async () => [],
            listAllWorkspaceTimezones: async () => [],
            listDueSoonCandidateTasks: async () => [],
          },
          taskReactions: {
            listByTask: async () => [],
            listCommentReactionsByTask: async () => [],
            listByComment: async () => [],
            addTaskReaction: async () => false,
            removeTaskReaction: async () => false,
            addCommentReaction: async () => false,
            removeCommentReaction: async () => false,
          },
          projectMessages: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            listByProject: async () => [],
            update: async () => ({ ok: false, reason: "NOT_FOUND" }),
            setPinned: async () => ({ ok: false, reason: "NOT_FOUND" }),
            softDelete: async () => ({ ok: false, reason: "NOT_FOUND" }),
            setConvertedTaskId: async () => null,
            createReply: async () => {
              throw new Error("not implemented");
            },
            findReplyById: async () => null,
            listRepliesByMessage: async () => [],
            listReplyStatsByMessageIds: async () => [],
            listParticipantUserIds: async () => [],
            updateReply: async () => ({ ok: false, reason: "NOT_FOUND" }),
            softDeleteReply: async () => ({ ok: false, reason: "NOT_FOUND" }),
            setReplyConvertedTaskId: async () => null,
            addMessageReaction: async () => false,
            removeMessageReaction: async () => false,
            listMessageReactionsByMessageIds: async () => [],
            addReplyReaction: async () => false,
            removeReplyReaction: async () => false,
            listReplyReactionsByMessageId: async () => [],
          },
          taskDependencies: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByPair: async () => null,
            listActiveByWorkspace: async () => [],
            listByTaskIds: async () => [],
            delete: async () => false,
          },
          notifications: {
            findPreferences: async () => null,
            upsertPreferences: async () => {
              throw new Error("not implemented");
            },
            recordBounce: async () => {
              throw new Error("not implemented");
            },
            resetBounce: async () => {
              throw new Error("not implemented");
            },
            enqueueIfAbsent: async () => null,
            claimNextImmediateBatch: async () => [],
            claimNextDueDigestGroup: async () => [],
            renewLease: async () => [],
            suppressByTaskIds: async () => [],
            reschedulePendingForUser: async () => 0,
            deferLeasedToDigest: async () => 0,
            markSent: async () => 0,
            markSuppressed: async () => 0,
            markRetryOrFailed: async () => 0,
            listByRecipient: async () => [],
            getQueueStats: async () => ({
              oldestDueAgeSeconds: null,
              pending: 0,
              digestPending: 0,
              leased: 0,
              sent: 0,
              suppressed: 0,
              failed: 0,
              bounced: 0,
            }),
          },
          ai: {
            findSettings: async () => null,
            findSettingsForUpdate: async () => null,
            upsertSettings: async () => {
              throw new Error("not implemented");
            },
            createProposal: async () => {
              throw new Error("not implemented");
            },
            listProposals: async () => [],
            createExecutionLog: async () => {
              throw new Error("not implemented");
            },
            finalizeExecutionLog: async () => null,
            countActiveInFlight: async () => 0,
            listExecutionLogs: async () => [],
            getUsageTotalsSince: async () => ({
              totalTokens: 0,
              estimatedCostMicros: 0,
              executionCount: 0,
            }),
          },
          taskTemplates: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdForUpdate: async () => null,
            listWorkspaceScoped: async () => [],
            listForProjectContext: async () => [],
            countByScope: async () => 0,
            updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            deleteById: async () => false,
          },
          projectTemplates: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdForUpdate: async () => null,
            listByWorkspace: async () => [],
            countByWorkspace: async () => 0,
            updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            deleteById: async () => false,
          },
          taskRecurrences: {
            findByTaskId: async () => null,
            findByTaskIdForUpdate: async () => null,
            create: async () => {
              throw new Error("not implemented");
            },
            updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
            transferToTask: async () => null,
            deleteByTaskId: async () => false,
            findRunBySlot: async () => null,
            recordRun: async () => null,
          },
          csvExportJobs: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdForUpdate: async () => null,
            markReady: async () => null,
            consumeForDelivery: async () => null,
            purgeExpiredBefore: async () => 0,
          },
          customFields: {
            listDefinitionsByProject: async () => [],
            findDefinitionById: async () => null,
            countActiveDefinitionsByProject: async () => 0,
            maxPositionByProject: async () => -1,
            createDefinition: async () => {
              throw new Error("not implemented");
            },
            updateDefinition: async () => ({ kind: "not_found" }),
            softDeleteDefinition: async () => ({ kind: "not_found" }),
            restoreDefinition: async () => ({ kind: "not_found" }),
            reorderDefinitions: async () => [],
            wasCreatedBy: async () => false,
            listFieldUsage: async () => [],
            listValuesByTaskIds: async () => [],
            upsertTaskFieldValue: async () => {
              throw new Error("not implemented");
            },
            deleteTaskFieldValue: async () => undefined,
            deleteAllValuesForTask: async () => undefined,
            deleteOptionValuesForRemovedOptions: async () => undefined,
            listWorkspaceLibrary: async () => [],
            findWorkspaceLibraryById: async () => null,
            createWorkspaceLibrary: async () => {
              throw new Error("not implemented");
            },
            updateWorkspaceLibrary: async () => ({ kind: "not_found" }),
            softDeleteWorkspaceLibrary: async () => ({ kind: "not_found" }),
            listProjectLinksByLibraryFieldId: async () => [],
            unlinkProjectDefinitionsByLibraryFieldId: async () => 0,
            syncProjectDefinitionsFromLibrary: async () => 0,
            countValuesByFieldId: async () => 0,
          },
          portfolios: {
            listPortfoliosByWorkspace: async () => [],
            findPortfolioById: async () => null,
            countActivePortfoliosByWorkspace: async () => 0,
            createPortfolio: async () => {
              throw new Error("not implemented");
            },
            updatePortfolio: async () => ({ kind: "not_found" }),
            softDeletePortfolio: async () => ({ kind: "not_found" }),
            listPortfolioProjectLinks: async () => [],
            replacePortfolioProjects: async () => ({ kind: "not_found" }),
            listUserCapacitiesByWorkspace: async () => [],
            findUserCapacity: async () => null,
            upsertUserCapacity: async () => {
              throw new Error("not implemented");
            },
            investment: async () => null,
            briefings: async () => [],
            publishBriefing: async () => false,
            investmentFlows: async () => [],
            saveInvestmentFlow: async () => false,
            recordInvestment: async () => false,
            reviewTasks: async () => [],
            aggregateProjectsTasks: async () => [],
            planning: async () => [],
            savePlan: async () => false,
            listEffort: async () => [],
            listOpenWorkloadTasks: async () => [],
          },
          devFlow: {
            listCyclesByProject: async () => [],
            findCycleById: async () => null,
            findActiveCycleByProject: async () => null,
            countActiveCyclesByProject: async () => 0,
            allocateNextCycleNumber: async () => 1,
            createCycle: async () => {
              throw new Error("not implemented");
            },
            updateCycle: async () => ({ kind: "not_found" }),
            softDeleteCycle: async () => ({ kind: "not_found" }),
            countCycleTaskStats: async () => new Map(),
            clearCycleOnTasks: async () => 0,
            listIncompleteTasksInCycle: async () => [],
            moveTasksToCycle: async () => 0,
            listTriageTasks: async () => [],
            countTriageQueue: async () => ({
              pending: 0,
              snoozed: 0,
              totalQueue: 0,
            }),
            findWebhookById: async () => null,
            findWebhookByProject: async () => null,
            upsertWebhook: async () => ({ kind: "secret_required" }),
            deleteWebhook: async () => "not_found",
            findDeliveryByWebhookAndDeliveryId: async () => null,
            tryInsertDelivery: async () => null,
            updateDeliveryOutcome: async () => undefined,
            listDeliveriesByProject: async () => [],
            upsertTaskGithubLink: async () => {
              throw new Error("not implemented");
            },
            listTaskGithubLinks: async () => [],
            findLinkedTaskIdsByGithubRef: async () => [],
          },
        }),
    };

    const app = createApp({
      clock: { now: () => new Date("2026-11-27T09:00:00.000Z") },
      dbHealth: { driver: "sqlite", ping: async () => ({ ok: true }) },
      auth: mockAuth,
      uow: mockUow,
      idGenerator: { next: () => usr1 as never },
    });

    const unauthRes = await app.request("/api/v1/me");
    expect(unauthRes.status).toBe(401);

    const meRes = await app.request("/api/v1/me", {
      headers: { authorization: "Bearer valid" },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toEqual({
      contractVersion: CONTRACT_VERSION,
      user: {
        id: usr1,
        email: "alice@example.com",
        displayName: "Alice",
        isInstanceAdmin: false,
        disabledAt: null,
        title: null,
        department: null,
        timezone: null,
        avatarColor: null,
        outOfOffice: {
          enabled: false,
          status: "off",
          startsAt: null,
          endsAt: null,
          message: null,
        },
      },
      memberships: [
        {
          membershipId: mbr1,
          workspaceId: wksA,
          workspaceSlug: "alpha",
          workspaceName: "Alpha",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    });

    const allowedWsRes = await app.request(`/api/v1/workspaces/${wksA}/membership`, {
      headers: { authorization: "Bearer valid" },
    });
    expect(allowedWsRes.status).toBe(200);

    const forbiddenWsRes = await app.request(`/api/v1/workspaces/${wksB}/membership`, {
      headers: { authorization: "Bearer valid" },
    });
    expect(forbiddenWsRes.status).toBe(403);
    expect(meRes.headers.get("cache-control")).toBe("no-store");

    // Mutating /api/v1/* guard rejects malformed Content-Length and missing Content-Type on bodyful POST
    const badLengthPost = await app.request(`/api/v1/workspaces/${wksA}/projects`, {
      method: "POST",
      headers: {
        authorization: "Bearer valid",
        "content-length": "not-a-number",
      },
    });
    expect(badLengthPost.status).toBe(400);

    const noCtReq = new Request(`http://127.0.0.1/api/v1/workspaces/${wksA}/projects`, {
      method: "POST",
      headers: { authorization: "Bearer valid" },
      body: JSON.stringify({ name: "No CT" }),
    });
    noCtReq.headers.delete("content-type");
    const noCtPost = await app.request(noCtReq);
    expect(noCtPost.status).toBe(400);

    const csvPrjId = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const oversizedCsvRes = await app.request(`/api/v1/projects/${csvPrjId}/tasks/import-csv`, {
      method: "POST",
      headers: {
        authorization: "Bearer valid",
        "content-type": "text/csv",
        "x-prood-upload": "1",
        "content-length": String(1024 * 1024 + 5),
      },
      body: "title\nshort",
    });
    expect(oversizedCsvRes.status).toBe(413);

    const abortedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("title\n"));
        controller.error(new Error("client reset"));
      },
    });
    const abortedCsvRes = await app.request(`/api/v1/projects/${csvPrjId}/tasks/import-csv`, {
      method: "POST",
      headers: {
        authorization: "Bearer valid",
        "content-type": "text/csv",
        "x-prood-upload": "1",
      },
      body: abortedStream,
      // @ts-expect-error Node fetch requires duplex for streaming request bodies
      duplex: "half",
    });
    expect(abortedCsvRes.status).toBe(400);
  });

  it("returns structured JSON 500 via app.onError and enforces server startup config & web security headers", async () => {
    const failingApp = createApp({
      clock: { now: () => new Date("2026-11-27T09:00:00.000Z") },
      dbHealth: {
        driver: "sqlite",
        ping: async () => {
          throw new Error("DB unreachable");
        },
      },
    });
    const errRes = await failingApp.request("/api/v1/health");
    expect(errRes.status).toBe(500);
    expect(await errRes.json()).toEqual({
      contractVersion: CONTRACT_VERSION,
      error: { code: "INTERNAL_ERROR", messageKey: "error.generic" },
    });

    // Server config guards
    expect(() =>
      resolveServerConfig({ NODE_ENV: "production" }),
    ).toThrow(/PROOD_AUTH_SECRET/);
    expect(() =>
      resolveServerConfig({ NODE_ENV: "production", PROOD_AUTH_SECRET: "short" }),
    ).toThrow(/32 characters/);
    expect(() =>
      resolveServerConfig({ PORT: "not-a-port" }),
    ).toThrow(/Invalid PORT/);
    expect(resolveServerConfig({ NODE_ENV: "development" })).toMatchObject({
      port: 3000,
      hostname: "127.0.0.1",
      baseURL: "http://127.0.0.1:3000",
    });

    // IPv6 host bracketing
    const ipv6Cfg = resolveServerConfig({ NODE_ENV: "test", HOST: "::1", PORT: "3000" });
    expect(ipv6Cfg).toMatchObject({
      port: 3000,
      hostname: "::1",
      baseURL: "http://[::1]:3000",
      mcpResource: "http://[::1]:3000/mcp",
    });
    expect(() => new URL(ipv6Cfg.baseURL)).not.toThrow();
    expect(resolveServerConfig({ NODE_ENV: "test", HOST: "[::1]", PORT: "4000" })).toMatchObject({
      hostname: "::1",
      baseURL: "http://[::1]:4000",
    });

    // Shutdown closes MCP streams before HTTP server finishes draining
    let closeCallback!: () => void;
    const steps: string[] = [];
    await shutdownServerResources({
      server: {
        close(cb) {
          steps.push("server.close");
          closeCallback = cb;
        },
        closeIdleConnections() {
          steps.push("server.closeIdleConnections");
        },
      },
      closeMcp: async () => {
        steps.push("closeMcp");
        closeCallback();
      },
      closeDb: async () => {
        steps.push("closeDb");
      },
      timeoutMs: 500,
    });
    expect(steps).toEqual([
      "server.close",
      "closeMcp",
      "server.closeIdleConnections",
      "closeDb",
    ]);

    // Bounded shutdown fallback triggers closeAllConnections if a stream stalls
    let forcedAll = false;
    await shutdownServerResources({
      server: {
        close() {
          // Intentionally never fires callback
        },
        closeAllConnections() {
          forcedAll = true;
        },
      },
      closeMcp: async () => {},
      closeDb: async () => {},
      timeoutMs: 20,
    });
    expect(forcedAll).toBe(true);

    // Static web asset security headers on /, /oauth/consent, /oauth/consent/
    const assetDir = mkdtempSync(join(tmpdir(), "prood-web-assets-"));
    try {
      writeFileSync(join(assetDir, "index.html"), "<html></html>");
      writeFileSync(join(assetDir, "shell.js"), "console.log(1);");
      writeFileSync(join(assetDir, "shell.css"), "body{}");

      const rootApp = createApp({
        clock: { now: () => new Date("2026-11-27T09:00:00.000Z") },
        dbHealth: { driver: "sqlite", ping: async () => ({ ok: true }) },
      });
      mountWebShellAssets(rootApp, assetDir);

      for (const route of ["/", "/oauth/consent", "/oauth/consent/"]) {
        const res = await rootApp.request(route);
        expect(res.status).toBe(200);
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }
      mkdirSync(join(assetDir, "chunks"), { recursive: true });
      writeFileSync(join(assetDir, "chunks", "settings-ABC123.js"), "export const x=1;");
      writeFileSync(join(assetDir, "chunks", "settings-ABC123.js.map"), "{}");

      const jsRes = await rootApp.request("/shell.js");
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");

      const chunkRes = await rootApp.request("/chunks/settings-ABC123.js");
      expect(chunkRes.status).toBe(200);
      expect(chunkRes.headers.get("content-type")).toContain("application/javascript");
      expect(chunkRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(chunkRes.headers.get("x-content-type-options")).toBe("nosniff");

      expect((await rootApp.request("/chunks/settings-ABC123.js.map")).status).toBe(404);
      expect((await rootApp.request("/chunks/..%2Fshell.js")).status).toBe(404);
      expect((await rootApp.request("/chunks/missing-000.js")).status).toBe(404);
    } finally {
      rmSync(assetDir, { recursive: true, force: true });
    }
  });
});

describe("@prood/server web shell static assets", () => {
  it("serves preloaded assets from memory with real br/gzip compression and conditional 304 responses", async () => {
    const fixture = createWebDistFixture();
    try {
      const rootApp = createAssetTestApp();
      mountWebShellAssets(rootApp, fixture.dir);

      const assetPath = "/assets/shell-ABC123.js";
      const source = fixture.contents.get("assets/shell-ABC123.js")!;

      const brRes = await rootApp.request(assetPath, {
        headers: { "accept-encoding": "br, gzip" },
      });
      expect(brRes.status).toBe(200);
      expect(brRes.headers.get("content-encoding")).toBe("br");
      expect(brRes.headers.get("vary")).toContain("Accept-Encoding");
      expect(brRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(brRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(brRes.headers.get("content-type")).toContain("javascript");
      const etag = brRes.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(etag!.startsWith('W/"')).toBe(true);
      const brBody = Buffer.from(await brRes.arrayBuffer());
      expect(brBody.equals(Buffer.from(source))).toBe(false);
      expect(brotliDecompressSync(brBody).toString("utf8")).toBe(source);

      const gzipRes = await rootApp.request(assetPath, {
        headers: { "accept-encoding": "gzip" },
      });
      expect(gzipRes.status).toBe(200);
      expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
      expect(gzipRes.headers.get("vary")).toContain("Accept-Encoding");
      expect(gzipRes.headers.get("etag")).toBe(etag);
      expect(
        gunzipSync(Buffer.from(await gzipRes.arrayBuffer())).toString("utf8"),
      ).toBe(source);

      const identityRes = await rootApp.request(assetPath, {
        headers: { "accept-encoding": "identity" },
      });
      expect(identityRes.status).toBe(200);
      expect(identityRes.headers.get("content-encoding")).toBeNull();
      expect(identityRes.headers.get("vary")).toContain("Accept-Encoding");
      expect(await identityRes.text()).toBe(source);

      const brDisabledRes = await rootApp.request(assetPath, {
        headers: { "accept-encoding": "br;q=0, gzip" },
      });
      expect(brDisabledRes.status).toBe(200);
      expect(brDisabledRes.headers.get("content-encoding")).toBe("gzip");
      expect(
        gunzipSync(
          Buffer.from(await brDisabledRes.arrayBuffer()),
        ).toString("utf8"),
      ).toBe(source);

      const gzipPreferredRes = await rootApp.request(assetPath, {
        headers: { "accept-encoding": "br;q=0.5, gzip;q=1.0" },
      });
      expect(gzipPreferredRes.status).toBe(200);
      expect(gzipPreferredRes.headers.get("content-encoding")).toBe("gzip");
      expect(
        gunzipSync(
          Buffer.from(await gzipPreferredRes.arrayBuffer()),
        ).toString("utf8"),
      ).toBe(source);

      const conditionalRes = await rootApp.request(assetPath, {
        headers: { "if-none-match": etag!, "accept-encoding": "br" },
      });
      expect(conditionalRes.status).toBe(304);
      expect(await conditionalRes.text()).toBe("");
      expect(conditionalRes.headers.get("etag")).toBe(etag);
      expect(conditionalRes.headers.get("vary")).toContain("Accept-Encoding");
      expect(conditionalRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(conditionalRes.headers.get("x-content-type-options")).toBe(
        "nosniff",
      );

      // Assets preloaded at mount stay available when the disk copies vanish
      // (for example during a rolling deploy replacing the dist directory).
      rmSync(join(fixture.dir, "assets", "shell-ABC123.js"));
      rmSync(join(fixture.dir, "index.html"));

      const cachedAssetRes = await rootApp.request(assetPath, {
        headers: { "accept-encoding": "identity" },
      });
      expect(cachedAssetRes.status).toBe(200);
      expect(await cachedAssetRes.text()).toBe(source);

      const cachedHtmlRes = await rootApp.request("/");
      expect(cachedHtmlRes.status).toBe(200);
      expect(cachedHtmlRes.headers.get("x-frame-options")).toBe("DENY");
      expect(cachedHtmlRes.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(await cachedHtmlRes.text()).toContain("/assets/shell-ABC123.js");
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("serves hashed assets and chunks immutably and loads hashed files added after mount", async () => {
    const fixture = createWebDistFixture();
    try {
      const rootApp = createAssetTestApp();
      mountWebShellAssets(rootApp, fixture.dir);

      const cachedExpectations: Array<{
        path: string;
        key: string;
        contentType: string;
      }> = [
        {
          path: "/assets/shell-ABC123.js",
          key: "assets/shell-ABC123.js",
          contentType: "application/javascript",
        },
        {
          path: "/assets/shell-ABC123.css",
          key: "assets/shell-ABC123.css",
          contentType: "text/css",
        },
        {
          path: "/chunks/settings-ABC123.js",
          key: "chunks/settings-ABC123.js",
          contentType: "application/javascript",
        },
      ];
      for (const expected of cachedExpectations) {
        const res = await rootApp.request(expected.path, {
          headers: { "accept-encoding": "gzip" },
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain(expected.contentType);
        expect(res.headers.get("cache-control")).toBe(
          "public, max-age=31536000, immutable",
        );
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(
          gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8"),
        ).toBe(fixture.contents.get(expected.key));
      }

      // New hashed files that appear after mount (rolling deploy) are loaded,
      // compressed, and cached on demand instead of returning 404.
      const newChunkSource = `export const fresh = "chunk";\n${"export const x = 2;\n".repeat(64)}`;
      const newChunkPath = join(fixture.dir, "chunks", "newchunk-XYZ789.js");
      writeFileSync(newChunkPath, newChunkSource);
      const newChunkRes = await rootApp.request(
        "/chunks/newchunk-XYZ789.js",
        { headers: { "accept-encoding": "br" } },
      );
      expect(newChunkRes.status).toBe(200);
      expect(newChunkRes.headers.get("content-encoding")).toBe("br");
      expect(newChunkRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(
        brotliDecompressSync(
          Buffer.from(await newChunkRes.arrayBuffer()),
        ).toString("utf8"),
      ).toBe(newChunkSource);

      const newViewsCssSource = `.views-late{display:block}\n${".late{display:block}\n".repeat(64)}`;
      const newViewsCssPath = join(
        fixture.dir,
        "assets",
        "views-XYZ789.css",
      );
      writeFileSync(newViewsCssPath, newViewsCssSource);
      const newViewsCssRes = await rootApp.request(
        "/assets/views-XYZ789.css",
        { headers: { "accept-encoding": "gzip" } },
      );
      expect(newViewsCssRes.status).toBe(200);
      expect(newViewsCssRes.headers.get("content-type")).toContain("text/css");
      expect(newViewsCssRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(
        gunzipSync(
          Buffer.from(await newViewsCssRes.arrayBuffer()),
        ).toString("utf8"),
      ).toBe(newViewsCssSource);

      // On-demand loads are cached too, so a later disk removal keeps working.
      rmSync(newChunkPath);
      const newChunkCachedRes = await rootApp.request(
        "/chunks/newchunk-XYZ789.js",
        { headers: { "accept-encoding": "identity" } },
      );
      expect(newChunkCachedRes.status).toBe(200);
      expect(await newChunkCachedRes.text()).toBe(newChunkSource);

      // Non-hashed asset names remain servable but must never be cached.
      writeFileSync(
        join(fixture.dir, "assets", "plain.js"),
        "export const plain = true;",
      );
      const plainRes = await rootApp.request("/assets/plain.js");
      expect(plainRes.status).toBe(200);
      expect(plainRes.headers.get("cache-control")).toBe("no-store");

      // Source maps, traversal attempts, and missing assets are rejected.
      writeFileSync(
        join(fixture.dir, "assets", "shell-ABC123.js.map"),
        "{}",
      );
      expect(
        (await rootApp.request("/assets/shell-ABC123.js.map")).status,
      ).toBe(404);
      expect(
        (await rootApp.request("/assets/..%2Findex.html")).status,
      ).toBe(404);
      expect(
        (await rootApp.request("/chunks/..%2F..%2Findex.html")).status,
      ).toBe(404);
      expect(
        (await rootApp.request("/assets/missing-ABC123.js")).status,
      ).toBe(404);
      expect(
        (await rootApp.request("/chunks/newchunk-XYZ789.js.map")).status,
      ).toBe(404);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("keeps HTML security headers on every shell route and compresses compatibility scripts", async () => {
    const fixture = createWebDistFixture();
    try {
      const rootApp = createAssetTestApp();
      mountWebShellAssets(rootApp, fixture.dir);

      const htmlRoutes = [
        "/",
        "/oauth/consent",
        "/oauth/consent/",
        "/automation/studio",
        "/automation/review",
      ];
      for (const route of htmlRoutes) {
        const res = await rootApp.request(route);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("content-security-policy")).toContain(
          "frame-ancestors 'none'",
        );
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("vary")).toContain("Accept-Encoding");
        expect(res.headers.get("etag")).toBeTruthy();
      }

      // Legacy standalone automation editor routes redirect into the integrated Studio
      const legacyRoot = await rootApp.request("/automation");
      expect(legacyRoot.status).toBe(302);
      expect(legacyRoot.headers.get("location")).toBe("/?view=automation");
      expect(legacyRoot.headers.get("cache-control")).toBe("no-store");

      const legacyProject = await rootApp.request(
        "/projects/prj_01arz3ndektsv4rrffq69g5fav/automation",
      );
      expect(legacyProject.status).toBe(302);
      expect(legacyProject.headers.get("location")).toBe(
        "/?project=prj_01arz3ndektsv4rrffq69g5fav&view=automation",
      );

      const legacyInvalidProject = await rootApp.request(
        "/projects/proj_1/automation",
      );
      expect(legacyInvalidProject.status).toBe(302);
      expect(legacyInvalidProject.headers.get("location")).toBe(
        "/?view=automation",
      );

      const compatibilityRoutes = [
        "/shell.js",
        "/shell.css",
        "/automation/studio.js",
        "/automation/review.js",
      ];
      for (const route of compatibilityRoutes) {
        const res = await rootApp.request(route, {
          headers: { "accept-encoding": "gzip" },
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("vary")).toContain("Accept-Encoding");
        expect(res.headers.get("content-encoding")).toBe("gzip");
        expect(
          gunzipSync(Buffer.from(await res.arrayBuffer())).byteLength,
        ).toBeGreaterThan(0);
      }
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});
