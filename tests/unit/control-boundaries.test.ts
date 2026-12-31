import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { MCP_TOOL_CATALOG, MCP_TOOL_REQUIRED_SCOPES } from "@prood/integration-mcp-sdk";
import type { AuthPort, AuthSessionInfo } from "@prood/application";
import { createSessionMiddleware, type AppContext } from "../../apps/server/src/middleware.js";
import { checkTokenScopes } from "../../packages/integrations/mcp-sdk/src/http-session-guard.js";

// Exercise the shared boundary with a sentinel continuation, never a business handler.
const entries = readFileSync("docs/entry-points.md", "utf8");
const sessions = [...entries.matchAll(/^([A-Z,]+) (\S+) (requireSessionWithCore|requireSession|session)\b/gm)]
  .flatMap(([, verbs, route, guard]) => verbs!.split(",").map(method => ({ method, route: route!, guard })));

it("has session and scope contracts for all registered boundary families", () => {
  expect(sessions.length).toBeGreaterThan(0);
  expect(new Set(sessions.map(row => row.guard))).toEqual(new Set(["requireSessionWithCore", "requireSession", "session"]));
  expect(MCP_TOOL_CATALOG.length).toBeGreaterThan(0);
});

for (const { method, route, guard } of sessions) {
  it("session rule for " + method + " " + route, async () => {
    const valid: AuthSessionInfo = {
      sessionId: "fixture", authProvider: "local", authSubject: "subject", email: "test@example.test",
      name: "Test", expiresAt: "2099-01-01T00:00:00Z",
    };
    const auth = { getSession: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(valid) } as unknown as AuthPort;
    const failure = vi.fn(async () => {});
    const middleware = createSessionMiddleware(auth, failure, { requireCoreDeps: guard !== "requireSession", hasCoreDeps: true });
    const next = vi.fn(async () => {});
    const set = vi.fn();
    const context = {
      req: { method, path: route, routePath: route, raw: { headers: new Headers() },
        url: "https://example.test" + route, queries: () => [] },
      json: (body: unknown, status: number) => Response.json(body, { status }), header: vi.fn(), set,
    } as unknown as AppContext;
    const denied = await middleware(context, next);
    expect(denied).toMatchObject({ status: 401 });
    expect(failure).toHaveBeenCalledWith(route, "UNAUTHORIZED");
    expect(next).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    await middleware(context, next);
    expect(set).toHaveBeenCalledWith("session", valid);
    expect(next).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledTimes(1);
  });
}

for (const tool of MCP_TOOL_CATALOG) {
  it("MCP scope contract for " + tool.name, () => {
    const expected = tool.annotations.readOnlyHint ? "prood:read" : "prood:write";
    expect(tool.requiredScopes).toContain(expected);
    const message = { method: "tools/call", params: { name: tool.name } };
    const check = (body: unknown, grants: readonly string[]) =>
      checkTokenScopes(MCP_TOOL_REQUIRED_SCOPES, "https://example.test/metadata", body, grants);
    expect(check(message, tool.requiredScopes)).toBeNull();
    for (const scope of tool.requiredScopes) {
      const remaining = tool.requiredScopes.filter(s => s !== scope);
      for (const body of [message, [{ method: "tools/list" }, message]]) {
        const denied = check(body, remaining);
        expect(denied?.status).toBe(403);
        expect(denied?.headers.get("www-authenticate")).toContain("insufficient_scope");
      }
    }
  });
}
