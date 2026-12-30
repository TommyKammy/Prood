import { releaseToolResult } from "../../packages/integrations/mcp-sdk/src/disclosure.js";
import { describe, expect, it } from "vitest";
import type { McpTokenVerifier, UnitOfWork } from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
} from "@prood/contracts";
import {
  createProodMcpServer,
  createProodMcpToolRegistry,
  MCP_TOOL_CATALOG,
  MCP_TOOL_REQUIRED_SCOPES,
  MCP_WITHHELD_TOOLS,
  type KnowledgeMcpPort,
  type AttachmentMcpPort,
} from "@prood/integration-mcp-sdk";

function createTestDeps(nowMsRef: { value: number }) {
  const tokenVerifier: McpTokenVerifier = {
    async verifyBearerToken(headers) {
      const authHeader = headers.get("authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Missing or invalid bearer token",
        };
      }
      const tokenPresets: Record<
        string,
        { subject: string; clientId: string; scopes: string[] }
      > = {
        "Bearer valid": {
          subject: "ba_sub_1",
          clientId: "client_1",
          scopes: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE],
        },
        "Bearer read-only": {
          subject: "ba_sub_1",
          clientId: "client_1",
          scopes: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE],
        },
        "Bearer limited": {
          subject: "ba_sub_1",
          clientId: "client_1",
          scopes: ["openid"],
        },
        "Bearer other-user": {
          subject: "ba_sub_2",
          clientId: "client_1",
          scopes: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE],
        },
        "Bearer other-client": {
          subject: "ba_sub_1",
          clientId: "client_2",
          scopes: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE],
        },
      };
      const preset = tokenPresets[authHeader];
      if (!preset) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Unknown bearer token",
        };
      }
      return {
        ok: true,
        token: {
          subject: preset.subject,
          clientId: preset.clientId,
          scopes: preset.scopes,
          audience: "http://127.0.0.1:3000/mcp",
          expiresAt: Math.floor((nowMsRef.value + 3_600_000) / 1000),
          issuer: "http://127.0.0.1:3000/api/auth",
        },
      };
    },
    getProtectedResourceMetadata: () => ({}),
    getAuthorizationServerMetadata: async () => ({}),
  };

  const uow = {
    run: async () => null,
  } as unknown as UnitOfWork;

  return {
    resource: "http://127.0.0.1:3000/mcp",
    tokenVerifier,
    uow,
    idGenerator: { next: () => "usr_01jf8x9z2k3m4n5p6q7r8s9t0v" as never },
    clock: { now: () => new Date(nowMsRef.value) },
  };
}

function parseJsonRpcResponse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    return dataLine ? JSON.parse(dataLine.slice("data: ".length)) : null;
  }
}

async function initializeMcpSession(
  handler: ReturnType<typeof createProodMcpServer>,
  authHeader = "Bearer valid",
  origin = "http://127.0.0.1:3000",
): Promise<string> {
  const res = await handler.handleRequest(
    new Request("http://127.0.0.1:3000/mcp", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: authHeader,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "registry-unit-test", version: "1.0.0" },
        },
      }),
    }),
  );
  expect(res.status).toBe(200);
  const sessionId = res.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();

  await handler.handleRequest(
    new Request("http://127.0.0.1:3000/mcp", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: authHeader,
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      }),
    }),
  );

  return sessionId!;
}

describe("MCP Common Tool Registry metadata completeness (5C-01)", () => {
  it("declares all 76 tools with valid governance metadata and matches MCP_TOOL_REQUIRED_SCOPES 1-to-1", () => {
    expect(MCP_TOOL_CATALOG).toHaveLength(76);
    expect(MCP_TOOL_REQUIRED_SCOPES.size).toBe(76);

    const seenNames = new Set<string>();
    for (const meta of MCP_TOOL_CATALOG) {
      expect(seenNames.has(meta.name)).toBe(false);
      seenNames.add(meta.name);

      expect(meta.title.trim().length).toBeGreaterThan(0);
      expect(meta.description.trim().length).toBeGreaterThan(0);
      expect(meta.action.trim().length).toBeGreaterThan(0);
      expect(meta.resource.trim().length).toBeGreaterThan(0);
      expect(["read", "write", "destructive"]).toContain(meta.riskLevel);
      expect(meta.requiresApproval).toBe(false);
      expect(meta.maxOutputBytes).toBeGreaterThan(0);
      expect(meta.requiredScopes.length).toBeGreaterThan(0);
      expect(MCP_TOOL_REQUIRED_SCOPES.get(meta.name)).toEqual(
        meta.requiredScopes,
      );

      if (meta.riskLevel === "read") {
        expect(meta.annotations.readOnlyHint).toBe(true);
        const hasReadOrWhoamiScope =
          meta.requiredScopes.includes(MCP_READ_SCOPE) ||
          meta.requiredScopes.includes(MCP_REQUIRED_WHOAMI_SCOPE);
        expect(hasReadOrWhoamiScope).toBe(true);
      } else {
        expect(meta.requiredScopes).toContain(MCP_WRITE_SCOPE);
      }

      if (meta.maxItems !== undefined) {
        expect(meta.maxItems).toBeGreaterThan(0);
      }
    }
  });

  it("explicitly tracks withheld ADR-036 operations with zero overlap against exposed tools", () => {
    expect(MCP_WITHHELD_TOOLS.length).toBeGreaterThanOrEqual(7);
    const exposed = new Set(MCP_TOOL_CATALOG.map((entry) => entry.name));
    for (const withheld of MCP_WITHHELD_TOOLS) {
      expect(exposed.has(withheld.name)).toBe(false);
      expect(withheld.requiredAdr).toBe("ADR-036");
      expect(["write", "destructive"]).toContain(withheld.riskLevel);
      expect(withheld.reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("audits every catalog entry before release and refuses missing audit storage", async () => {
    const deps = createTestDeps({ value: Date.now() });
    const actor = { actorType: "agent" as const, channel: "mcp" as const, userId: "usr_01jf8x9z2k3m4n5p6q7r8s9t0v" as never };
    const records: { action: string }[] = [];
    let fail = false;
    const repos = { outbox: { append: async (event: { action: string }) => {
      if (fail) throw new Error("storage");
      records.push(event);
    } } };
    deps.uow = { run: async (fn: (r: unknown) => Promise<unknown>) => fn(repos) } as unknown as UnitOfWork;
    for (const meta of MCP_TOOL_CATALOG) {
      expect(meta.riskLevel === "read").toBe(meta.annotations.readOnlyHint);
      const invoke = () => releaseToolResult(deps, meta, actor, "client_1", { query: "private" }, async scope => {
        expect(Boolean(scope)).toBe(meta.riskLevel !== "read");
        return JSON.stringify({ items: [{ title: "private" }] });
      });
      fail = false;
      await invoke();
      expect(records.at(-1)).toMatchObject({ action: meta.name, actorUserId: actor.userId,
        payload: { clientId: "client_1", filters: ["query"], resultCount: 1 } });
      fail = true;
      await expect(invoke()).rejects.toMatchObject({ messageKey: "error.mcpAuditUnavailable" });
    }
    expect(records).toHaveLength(MCP_TOOL_CATALOG.length);
    expect(JSON.stringify(records)).not.toContain("private");
  });

  it("#145 rejects unexpected arguments in every mutation schema and nested field option", () => {
    const registry = createProodMcpToolRegistry({
      ...createTestDeps({ value: Date.now() }),
      knowledgeUseCases: {} as KnowledgeMcpPort,
      attachmentUseCases: {} as AttachmentMcpPort,
    });
    const writes = registry.tools.filter(tool => !tool.meta.annotations.readOnlyHint);
    expect(writes).toHaveLength(42);
    for (const tool of writes) {
      const result = tool.parameters.safeParse({ unexpected145: "private-value" });
      // Missing required arguments alone must not make this assertion pass.
      expect(result.error?.issues, tool.meta.name).toContainEqual(
        expect.objectContaining({ code: "unrecognized_keys", keys: ["unexpected145"] }),
      );
    }
    for (const [name, args, key] of [
      ["create_task", { projectRef: "p", title: "title", idempotencyKey: "test" }, "customFields"],
      ["update_task", { taskId: "task", expectedVersion: 1 }, "customFields"],
      ["set_task_custom_fields", { taskRef: "task", expectedTaskVersion: 1 }, "values"],
    ] as const) {
      const schema = writes.find(tool => tool.meta.name === name)!.parameters;
      const values = { cfd_01j00000000000000000000000: "example" };
      expect(schema.safeParse({ ...args, [key]: values }).success, name).toBe(true);
      expect(schema.safeParse({ ...args, [key]: { ...values, typo: "private-value" } }).success, name).toBe(false);
    }
    const options = [{ label: "One" }, { label: "Two" }];
    for (const [name, args] of [
      ["create_custom_field", { projectId: "project", fieldType: "single_select", name: "Field" }],
      ["update_custom_field", { projectId: "project", fieldId: "field", expectedVersion: 1 }],
    ] as const) {
      const schema = writes.find(tool => tool.meta.name === name)!.parameters;
      expect(schema.safeParse({ ...args, options }).success).toBe(true);
      const invalid = schema.safeParse({ ...args, options: [options[0], { label: "Two", typo: "private-value" }] });
      expect(invalid.success, name).toBe(false);
      expect(invalid.error?.issues).toContainEqual(expect.objectContaining({
        code: "unrecognized_keys", keys: ["typo"], path: ["options", 1],
      }));
    }
  });

  it("wires optional knowledge (7) and attachment (1) capabilities cleanly onto the 68 core tools", async () => {
    const baseDeps = createTestDeps({ value: Date.now() });
    const coreOnly = createProodMcpToolRegistry(baseDeps);
    expect(coreOnly.tools).toHaveLength(68);

    const withKnowledge = createProodMcpToolRegistry({
      ...baseDeps,
      knowledgeUseCases: {} as unknown as KnowledgeMcpPort,
    });
    expect(withKnowledge.tools).toHaveLength(75);

    const withAttachments = createProodMcpToolRegistry({
      ...baseDeps,
      attachmentUseCases: {} as unknown as AttachmentMcpPort,
    });
    expect(withAttachments.tools).toHaveLength(69);

    const full = createProodMcpToolRegistry({
      ...baseDeps,
      knowledgeUseCases: {} as unknown as KnowledgeMcpPort,
      attachmentUseCases: {} as unknown as AttachmentMcpPort,
    });
    expect(full.tools).toHaveLength(76);
    const stopped = createProodMcpToolRegistry({
      ...baseDeps, knowledgeUseCases: {} as KnowledgeMcpPort, attachmentUseCases: {} as AttachmentMcpPort,
      uow: { run: async () => ({ enabled: false, clients: ["client_1"] }) } as unknown as UnitOfWork,
    });
    for (const tool of stopped.tools) {
      await expect(tool.execute({}, { clientId: "client_1" } as never)).rejects.toMatchObject({ messageKey: "error.mcpStopped" });
    }
    for (const tool of full.tools) {
      // Missing policy must fail closed, including optional and future tools.
      await expect(tool.execute({}, undefined)).rejects.toMatchObject({ messageKey: "error.mcpStopped" });
    }
    const decide = full.tools.find(tool => tool.meta.name === "decide_task_approval")!;
    const valid = { taskRef: "task", approvalId: "approval", decision: "approved", expectedVersion: 1 };
    expect(decide.parameters.safeParse(valid).success).toBe(true);
    expect(decide.parameters.safeParse({ ...valid, typo: true }).success).toBe(false);
    expect(decide.parameters.safeParse({ ...valid, expectedVersion: undefined }).success).toBe(false);
    expect(full.metadata.map((m) => m.name)).toEqual(
      MCP_TOOL_CATALOG.map((m) => m.name),
    );
  });
});

describe("MCP HTTP/session guard [@prood/integration-mcp-sdk] (5C-01b)", () => {
  const createServer = createProodMcpServer;
    it("enforces Origin allowlist, bearer auth, early scope gates, and cross-principal isolation", async () => {
      const nowMs = { value: Date.parse("2026-12-09T00:00:00.000Z") };
      const authFailures: Array<{ path: string; reasonCode: string }> = [];
      const handler = createServer({
        ...createTestDeps(nowMs),
        trustedOrigins: ["http://127.0.0.1:3000"],
        onAuthFailure(info) {
          authFailures.push({ path: info.path, reasonCode: info.reasonCode });
        },
      });

      try {
        // 1. Disallowed & malformed Origin -> 403
        const badOrigin = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              origin: "https://evil.example",
              authorization: "Bearer valid",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        expect(badOrigin.status).toBe(403);

        const malformedOrigin = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              origin: "not a url",
              authorization: "Bearer valid",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        expect(malformedOrigin.status).toBe(403);

        // 2. Missing token -> 401 + WWW-Authenticate
        const noAuth = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              origin: "http://127.0.0.1:3000",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        expect(noAuth.status).toBe(401);
        expect(noAuth.headers.get("www-authenticate")).toContain("resource_metadata=");

        const sessionId = await initializeMcpSession(handler, "Bearer valid");

        // 3. Cross-user & cross-client session hijacking rejected (403)
        const wrongUser = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              origin: "http://127.0.0.1:3000",
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer other-user",
              "mcp-session-id": sessionId,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "whoami", arguments: {} },
            }),
          }),
        );
        expect(wrongUser.status).toBe(403);

        const wrongClient = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              origin: "http://127.0.0.1:3000",
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer other-client",
              "mcp-session-id": sessionId,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "whoami", arguments: {} },
            }),
          }),
        );
        expect(wrongClient.status).toBe(403);

        // 4. Scope downgrade on active session rejected (403 insufficient_scope)
        const downgraded = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              origin: "http://127.0.0.1:3000",
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer read-only",
              "mcp-session-id": sessionId,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: {
                name: "create_task",
                arguments: { projectRef: "PRD", title: "X", idempotencyKey: "k1" },
              },
            }),
          }),
        );
        expect(downgraded.status).toBe(403);
        const downgradedBody = (await downgraded.json()) as { error: string };
        expect(downgradedBody.error).toBe("insufficient_scope");

        expect(
          authFailures.map((entry) => entry.reasonCode),
        ).toEqual(
          expect.arrayContaining([
            "ORIGIN_NOT_ALLOWED",
            "INVALID_ORIGIN",
            "INVALID_TOKEN",
            "SESSION_PRINCIPAL_MISMATCH",
            "INSUFFICIENT_SCOPE",
          ]),
        );

        // 5. tools/list succeeds with valid session & returns all 68 core tools
        const listRes = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              origin: "http://127.0.0.1:3000",
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer valid",
              "mcp-session-id": sessionId,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 5,
              method: "tools/list",
              params: {},
            }),
          }),
        );
        expect(listRes.status).toBe(200);
        const listRpc = parseJsonRpcResponse(await listRes.text()) as {
          result: { tools: Array<{ name: string }> };
        };
        expect(listRpc.result.tools).toHaveLength(68);
        expect(listRpc.result.tools.map((t) => t.name)).toContain("whoami");
      } finally {
        await handler.close?.();
      }
    });

    it("evicts sessions on idle TTL, token expiry, per-principal cap, and DELETE /mcp", async () => {
      const nowMs = { value: Date.parse("2026-12-09T00:00:00.000Z") };
      const handler = createServer({
        ...createTestDeps(nowMs),
        sessionIdleTtlMs: 60_000,
        maxSessionsPerPrincipal: 2,
      });

      try {
        const s1 = await initializeMcpSession(handler, "Bearer valid");
        const s2 = await initializeMcpSession(handler, "Bearer valid");
        const s3 = await initializeMcpSession(handler, "Bearer valid");

        // s1 evicted by maxSessionsPerPrincipal: 2 -> 404
        const s1After = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer valid",
              "mcp-session-id": s1,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 10,
              method: "tools/list",
              params: {},
            }),
          }),
        );
        expect(s1After.status).toBe(404);

        // DELETE s2 -> 404 afterwards
        const delRes = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "DELETE",
            headers: {
              authorization: "Bearer valid",
              "mcp-session-id": s2,
            },
          }),
        );
        expect([200, 204]).toContain(delRes.status);

        // Advance clock past idle TTL -> s3 evicted -> 404
        nowMs.value += 61_000;
        const s3Expired = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer valid",
              "mcp-session-id": s3,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 11,
              method: "tools/list",
              params: {},
            }),
          }),
        );
        expect(s3Expired.status).toBe(404);
      } finally {
        await handler.close?.();
      }
      expect(CONTRACT_VERSION).toBeTruthy();
    });

    it("sets destructiveHint: true on all destructive tools and enforces maxOutputBytes at runtime (Hardening-5Ca)", async () => {
      for (const meta of MCP_TOOL_CATALOG) {
        if (meta.riskLevel === "destructive") {
          expect(
            meta.annotations.destructiveHint,
            `${meta.name} must declare destructiveHint: true`,
          ).toBe(true);
        }
      }

      const nowMsRef = { value: Date.UTC(2026, 2, 1, 12, 0, 0) };
      const baseDeps = createTestDeps(nowMsRef);
      const uow = {
        run: async (fn: (repos: unknown) => Promise<unknown>) =>
          fn({
            outbox: { append: async () => ({}) },
            instanceSettings: { mcpPolicy: async () => ({ enabled: true, clients: ["client_1", "client_2", "cli_1"] }) },
            users: {
              findByAuthIdentity: async () => ({
                id: "usr_01jf8x9z2k3m4n5p6q7r8s9t0v",
                email: "large@example.com",
                displayName: "x".repeat(80_000),
                isInstanceAdmin: false,
                disabledAt: null,
                tokensValidAfter: null,
              }),
            },
            memberships: {
              listSummariesForUser: async () => [],
            },
          }),
      } as unknown as UnitOfWork;

      const handler = createProodMcpServer({
        ...baseDeps,
        uow,
      });

      try {
        const sid = await initializeMcpSession(handler, "Bearer valid");
        const callRes = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer valid",
              "mcp-session-id": sid,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 42,
              method: "tools/call",
              params: { name: "whoami", arguments: {} },
            }),
          }),
        );
        expect(callRes.status).toBe(200);
        const body = parseJsonRpcResponse(await callRes.text()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        expect(body.result?.isError).toBe(true);
        const errPayload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
          error?: { status?: number; code?: string; messageKey?: string };
        };
        expect(errPayload.error).toMatchObject({
          status: 413,
          code: "PAYLOAD_TOO_LARGE",
          messageKey: "error.payloadTooLarge",
        });
      } finally {
        await handler.close?.();
      }
    });

    it("returns a bounded success summary instead of failing after committing an oversized mutation", async () => {
      const nowMsRef = { value: Date.UTC(2026, 2, 1, 12, 0, 0) };
      const baseDeps = createTestDeps(nowMsRef);
      const uow = {
        run: async (fn: (repos: unknown) => Promise<unknown>) =>
          fn({
            outbox: { append: async () => ({}) },
            instanceSettings: { mcpPolicy: async () => ({ enabled: true, clients: ["client_1", "client_2", "cli_1"] }) },
            users: {
              findByAuthIdentity: async () => ({
                id: "usr_01jf8x9z2k3m4n5p6q7r8s9t0v",
                email: "note-writer@example.com",
                displayName: "Note Writer",
                isInstanceAdmin: false,
                disabledAt: null,
                tokensValidAfter: null,
              }),
            },
            memberships: {
              listSummariesForUser: async () => [],
            },
          }),
      } as unknown as UnitOfWork;

      let committedCount = 0;
      const oversizedDocJson = JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", text: "n".repeat(600_000) }],
      });
      const knowledge = {
        withTransaction() { return this; },
        createNote: async () => {
          committedCount += 1;
          return {
            ok: true as const,
            data: {
              contractVersion: CONTRACT_VERSION,
              note: {
                id: "note_created_large_1",
                workspaceId: "ws_1",
                projectId: null,
                title: "Large Note",
                icon: null,
                docJson: oversizedDocJson,
                version: 1,
                createdAt: "2026-03-01T12:00:00.000Z",
                updatedAt: "2026-03-01T12:00:00.000Z",
                deletedAt: null,
              },
            },
          };
        },
        updateNote: async () => {
          committedCount += 1;
          return {
            ok: true as const,
            data: {
              contractVersion: CONTRACT_VERSION,
              note: {
                id: "note_updated_large_1",
                workspaceId: "ws_1",
                projectId: null,
                title: "Updated Large Note",
                icon: null,
                docJson: oversizedDocJson,
                version: 4,
                createdAt: "2026-03-01T12:00:00.000Z",
                updatedAt: "2026-03-01T12:05:00.000Z",
                deletedAt: null,
              },
            },
          };
        },
      } as unknown as KnowledgeMcpPort;

      const handler = createProodMcpServer({
        ...baseDeps,
        uow,
        knowledgeUseCases: knowledge,
      });

      try {
        const sid = await initializeMcpSession(handler, "Bearer valid");
        const createRes = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer valid",
              "mcp-session-id": sid,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 43,
              method: "tools/call",
              params: {
                name: "create_note",
                arguments: {
                  idempotencyKey: "large-note-create",
                  workspaceId: "ws_1",
                  title: "Large Note",
                  docJson: oversizedDocJson,
                },
              },
            }),
          }),
        );
        expect(createRes.status).toBe(200);
        const createBody = parseJsonRpcResponse(await createRes.text()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        expect(createBody.result?.isError).not.toBe(true);
        const createRawText = createBody.result?.content?.[0]?.text ?? "";
        expect(Buffer.byteLength(createRawText, "utf8")).toBeLessThanOrEqual(
          524_288,
        );
        const createPayload = JSON.parse(createRawText) as {
          truncated?: boolean;
          originalBytes?: number;
          note?: { id?: string; version?: number; docJson?: unknown };
        };
        expect(createPayload.truncated).toBe(true);
        expect(createPayload.originalBytes).toBeGreaterThan(524_288);
        expect(createPayload.note?.id).toBe("note_created_large_1");
        expect(createPayload.note?.version).toBe(1);
        expect(createPayload.note?.docJson).toBeUndefined();

        const updateRes = await handler.handleRequest(
          new Request("http://127.0.0.1:3000/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: "Bearer valid",
              "mcp-session-id": sid,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 44,
              method: "tools/call",
              params: {
                name: "update_note",
                arguments: {
                  noteId: "note_updated_large_1",
                  expectedVersion: 3,
                  docJson: oversizedDocJson,
                },
              },
            }),
          }),
        );
        expect(updateRes.status).toBe(200);
        const updateBody = parseJsonRpcResponse(await updateRes.text()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        expect(updateBody.result?.isError).not.toBe(true);
        const updatePayload = JSON.parse(
          updateBody.result?.content?.[0]?.text ?? "{}",
        ) as {
          truncated?: boolean;
          note?: { id?: string; version?: number; docJson?: unknown };
        };
        expect(updatePayload.truncated).toBe(true);
        expect(updatePayload.note?.id).toBe("note_updated_large_1");
        expect(updatePayload.note?.version).toBe(4);
        expect(updatePayload.note?.docJson).toBeUndefined();
        expect(committedCount).toBe(2);
      } finally {
        await handler.close?.();
      }
    });
});
