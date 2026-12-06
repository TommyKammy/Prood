import { describe, expect, it } from "vitest";
import type { McpTokenVerifier, UnitOfWork } from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
} from "@prood/contracts";
import {
  generateEntityId,
  MAX_TASK_FILTER_TOKENS,
  resolveTaskFilter,
} from "@prood/domain";
import {
  createProodMcpServer,
  MCP_TOOL_REQUIRED_SCOPES,
} from "@prood/integration-fastmcp";

function createMcpTestHarness(nowMsRef: { value: number }) {
  const tokenVerifier: McpTokenVerifier = {
    async verifyBearerToken(headers) {
      const auth = headers.get("authorization");
      const scopes =
        auth === "Bearer read"
          ? [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE]
          : auth === "Bearer write"
            ? [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE]
            : ["openid"];
      return {
        ok: true,
        token: {
          subject: "usr_subject_1",
          clientId: "client_1",
          scopes,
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

  return createProodMcpServer({
    resource: "http://127.0.0.1:3000/mcp",
    tokenVerifier,
    uow,
    idGenerator: { next: () => "usr_01jf8x9z2k3m4n5p6q7r8s9t0v" as never },
    clock: { now: () => new Date(nowMsRef.value) },
    sessionIdleTtlMs: 1_000,
  });
}

async function parseMcpJsonOrSse(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLine = trimmed
    .split("\n")
    .find((line) => line.startsWith("data:"));
  if (!dataLine) {
    throw new Error(`Unexpected MCP response: ${text}`);
  }
  return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
}

describe("Stage 4.5 Hardening-a unit guards", () => {
  it("keeps MCP_TOOL_REQUIRED_SCOPES in 1:1 parity with all registered FastMCP tools (M-1)", async () => {
    const nowMs = { value: 1_795_000_000_000 };
    const handler = createMcpTestHarness(nowMs);

    const initRes = await handler.handleRequest(
      new Request("http://127.0.0.1:3000/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer write",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "parity-test", version: "1.0.0" },
          },
        }),
      }),
    );
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();

    const listRes = await handler.handleRequest(
      new Request("http://127.0.0.1:3000/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer write",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      }),
    );
    expect(listRes.status).toBe(200);
    const parsed = await parseMcpJsonOrSse(listRes);
    const tools = (parsed.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.length).toBeGreaterThan(20);
    for (const tool of tools) {
      expect(
        MCP_TOOL_REQUIRED_SCOPES.has(tool.name),
        `Missing TOOL_REQUIRED_SCOPES entry for MCP tool ${tool.name}`,
      ).toBe(true);
    }
    expect(MCP_TOOL_REQUIRED_SCOPES.get("list_project_sections")).toEqual([
      MCP_READ_SCOPE,
    ]);
    for (const writeSecTool of [
      "create_project_section",
      "update_project_section",
      "reorder_project_section",
      "delete_project_section",
    ]) {
      expect(MCP_TOOL_REQUIRED_SCOPES.get(writeSecTool)).toEqual([
        MCP_WRITE_SCOPE,
      ]);
    }

    await handler.close?.();
  });

  it("rejects under-scoped MCP section tool calls at early checkTokenScopes gate without extending session TTL (M-1)", async () => {
    const nowMs = { value: 1_795_000_000_000 };
    const handler = createMcpTestHarness(nowMs);

    const initRes = await handler.handleRequest(
      new Request("http://127.0.0.1:3000/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer limited",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "scope-gate-test", version: "1.0.0" },
          },
        }),
      }),
    );
    const sessionId = initRes.headers.get("mcp-session-id")!;

    // Advance close to TTL (800ms out of 1000ms), then call under-scoped section tool.
    // Early rejection must return 403 insufficient_scope WITHOUT calling touchSession().
    nowMs.value += 800;
    const deniedRead = await handler.handleRequest(
      new Request("http://127.0.0.1:3000/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer limited",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "list_project_sections",
            arguments: { projectId: "prj_01jf8x9z2k3m4n5p6q7r8s9t0v" },
          },
        }),
      }),
    );
    expect(deniedRead.status).toBe(403);
    expect(deniedRead.headers.get("www-authenticate")).toContain(MCP_READ_SCOPE);

    const deniedWrite = await handler.handleRequest(
      new Request("http://127.0.0.1:3000/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer read",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "create_project_section",
            arguments: {
              projectId: "prj_01jf8x9z2k3m4n5p6q7r8s9t0v",
              name: "Should Reject Early",
            },
          },
        }),
      }),
    );
    expect(deniedWrite.status).toBe(403);
    expect(deniedWrite.headers.get("www-authenticate")).toContain(MCP_WRITE_SCOPE);

    // Advance another 300ms (total 1100ms since initialize): if touchSession had been
    // called at t+800ms the session would still be alive; because early gate returned
    // beforehand, the session has expired (404).
    nowMs.value += 300;
    const expiredCheck = await handler.handleRequest(
      new Request("http://127.0.0.1:3000/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer limited",
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        }),
      }),
    );
    expect(expiredCheck.status).toBe(404);

    await handler.close?.();
  });

  it("caps filter token dimensions at MAX_TASK_FILTER_TOKENS = 100 (L-1)", () => {
    expect(MAX_TASK_FILTER_TOKENS).toBe(100);
    const makeIds = <P extends "sec" | "sts" | "usr">(prefix: P, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const rand = new Uint8Array(10);
        rand[0] = (idx >> 8) & 0xff;
        rand[1] = idx & 0xff;
        return generateEntityId(prefix, 1_795_000_000_000 + idx, rand);
      });

    const ctx = {
      now: new Date("2026-12-07T00:00:00.000Z"),
      timezone: "UTC",
      actorUserId: makeIds("usr", 1)[0]!,
    };

    expect(resolveTaskFilter({ section: makeIds("sec", 100) }, ctx).ok).toBe(true);
    expect(resolveTaskFilter({ section: makeIds("sec", 101) }, ctx).ok).toBe(false);
    expect(resolveTaskFilter({ status: makeIds("sts", 100) }, ctx).ok).toBe(true);
    expect(resolveTaskFilter({ status: makeIds("sts", 101) }, ctx).ok).toBe(false);
    expect(resolveTaskFilter({ assignee: makeIds("usr", 100) }, ctx).ok).toBe(true);
    expect(resolveTaskFilter({ assignee: makeIds("usr", 101) }, ctx).ok).toBe(false);
    expect(resolveTaskFilter({ createdBy: makeIds("usr", 100) }, ctx).ok).toBe(true);
    expect(resolveTaskFilter({ createdBy: makeIds("usr", 101) }, ctx).ok).toBe(false);
  });

  it("keeps ContractVersion constant intact", () => {
    expect(CONTRACT_VERSION).toBeTruthy();
  });
});
