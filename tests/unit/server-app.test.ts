import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("@prood/server Web-Standard app", () => {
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
          automation: {
            lockOperation: async () => {},
            routed: async () => [],
            members: async () => [],
            events: async () => [],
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
              createdAt: "2026-11-27T00:00:00.000Z",
              updatedAt: "2026-11-27T00:00:00.000Z",
            }),
            create: async () => {
              throw new Error("not implemented");
            },
            linkAuthIdentity: async () => {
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
          },
          projects: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdForUpdate: async () => null,
            lockForTaskWrite: async () => false,
            updateKind: async () => null,
            listByWorkspace: async () => [],
            upsertMembership: async () => {
              throw new Error("not implemented");
            },
            findMembership: async () => null,
            deleteMembership: async () => false,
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
          tasks: {
            create: async () => {
              throw new Error("not implemented");
            },
            findById: async () => null,
            findByIdIncludingDeleted: async () => null,
            lockByIdsForUpdate: async () => [],
            listByProject: async () => [],
            listTopLevelByProject: async () => [],
            listSubtasks: async () => [],
            listSubtasksByParentIds: async () => [],
            searchInWorkspace: async () => [],
            update: async () => null,
            updateSortOrder: async () => null,
            bulkUpdateSortOrders: async () => {},
            clearParentTaskIds: async () => {},
            updateStatusForTaskIds: async () => {},
            replaceStatusInProject: async () => {},
            softDeleteSubtree: async () => 0,
            deleteById: async () => false,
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
      user: { id: usr1, email: "alice@example.com", displayName: "Alice" },
      memberships: [
        {
          membershipId: mbr1,
          workspaceId: wksA,
          workspaceSlug: "alpha",
          workspaceName: "Alpha",
          role: "admin",
        },
      ],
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
    expect(resolveServerConfig({})).toMatchObject({
      port: 3000,
      hostname: "127.0.0.1",
      baseURL: "http://127.0.0.1:3000",
    });

    // IPv6 host bracketing
    const ipv6Cfg = resolveServerConfig({ HOST: "::1", PORT: "3000" });
    expect(ipv6Cfg).toMatchObject({
      port: 3000,
      hostname: "::1",
      baseURL: "http://[::1]:3000",
      mcpResource: "http://[::1]:3000/mcp",
    });
    expect(() => new URL(ipv6Cfg.baseURL)).not.toThrow();
    expect(resolveServerConfig({ HOST: "[::1]", PORT: "4000" })).toMatchObject({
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
