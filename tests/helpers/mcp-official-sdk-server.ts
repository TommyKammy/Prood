import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { McpHttpHandler } from "@prood/application";
import {
  createProodMcpHttpHandler,
  createProodMcpToolRegistry,
  McpToolExecutionError,
  type ProodMcpServerDeps,
  type ProodMcpSessionAuth,
} from "@prood/integration-fastmcp";

const MAX_TOOL_INPUT_ELEMENTS = 10_000;

/**
 * Evaluation MCP handler powered by the official `@modelcontextprotocol/sdk`
 * (`McpServer` + `WebStandardStreamableHTTPServerTransport`) backed by the
 * exact same shared Prood Tool Registry and HTTP/session guard as FastMCP.
 */
export function createOfficialSdkMcpServer(
  deps: ProodMcpServerDeps,
): McpHttpHandler {
  const registry = createProodMcpToolRegistry(deps);

  return createProodMcpHttpHandler(deps, {
    requiredScopes: registry.requiredScopes,
    async connectSession({ sessionAuth, onSessionInitialized, onSessionClosed }) {
      let currentAuth: ProodMcpSessionAuth | undefined = sessionAuth;

      const mcpServer = new McpServer(
        { name: "Prood MCP", version: "0.0.1" },
        { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS },
      );

      for (const registered of registry.tools) {
        const registerTool = mcpServer.registerTool.bind(mcpServer) as unknown as (
          name: string,
          config: {
            title?: string;
            description?: string;
            inputSchema?: unknown;
            annotations?: unknown;
          },
          cb: (args: Record<string, unknown>) => Promise<{
            isError?: boolean;
            content: Array<{ type: "text"; text: string }>;
          }>,
        ) => void;
        registerTool(
          registered.meta.name,
          {
            title: registered.meta.title,
            description: registered.meta.description,
            inputSchema: registered.parameters,
            annotations: registered.meta.annotations,
          },
          async (args) => {
            try {
              const text = await registered.execute(
                args ?? {},
                currentAuth,
              );
              return {
                content: [{ type: "text" as const, text }],
              };
            } catch (error) {
              if (error instanceof McpToolExecutionError) {
                return {
                  isError: true,
                  content: [{ type: "text" as const, text: error.message }],
                };
              }
              throw error;
            }
          },
        );
      }

      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => globalThis.crypto.randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: onSessionInitialized,
        onsessionclosed: onSessionClosed,
      });

      await mcpServer.connect(transport);

      return {
        handleRequest(request, parsedBody) {
          return transport.handleRequest(
            request,
            parsedBody !== undefined ? { parsedBody } : undefined,
          );
        },
        updateAuth(nextAuth) {
          currentAuth = nextAuth;
        },
        async close() {
          await Promise.allSettled([mcpServer.close(), transport.close()]);
        },
      };
    },
  });
}
