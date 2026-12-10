import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  isAuditBackpressureError,
  type McpHttpHandler,
} from "@prood/application";
import {
  buildUnauthorizedResponse,
  createProodMcpHttpHandler,
  jsonRpcErrorResponse,
  sanitizeHeaderValue,
  type McpSessionTransportHandle,
  type McpTransportDriver,
} from "./http-session-guard.js";
import {
  createProodMcpToolRegistry,
  MCP_TOOL_CATALOG,
  MCP_TOOL_REQUIRED_SCOPES,
  MCP_WITHHELD_TOOLS,
} from "./tool-registry.js";
import {
  McpToolExecutionError,
  type AttachmentMcpPort,
  type KnowledgeMcpPort,
  type McpOptionalCapability,
  type McpPortResult,
  type McpToolAnnotations,
  type McpToolMetadata,
  type McpToolRiskLevel,
  type McpWithheldToolMetadata,
  type ProodMcpServerDeps,
  type ProodMcpSessionAuth,
  type ProodMcpToolRegistry,
  type RegisteredMcpTool,
} from "./types.js";

const MAX_TOOL_INPUT_ELEMENTS = 10_000;

export {
  buildUnauthorizedResponse,
  createProodMcpHttpHandler,
  createProodMcpToolRegistry,
  jsonRpcErrorResponse,
  MCP_TOOL_CATALOG,
  MCP_TOOL_REQUIRED_SCOPES,
  MCP_WITHHELD_TOOLS,
  McpToolExecutionError,
  sanitizeHeaderValue,
  type AttachmentMcpPort,
  type KnowledgeMcpPort,
  type McpOptionalCapability,
  type McpPortResult,
  type McpSessionTransportHandle,
  type McpToolAnnotations,
  type McpToolMetadata,
  type McpToolRiskLevel,
  type McpTransportDriver,
  type McpWithheldToolMetadata,
  type ProodMcpServerDeps,
  type ProodMcpSessionAuth,
  type ProodMcpToolRegistry,
  type RegisteredMcpTool,
};

/**
 * Creates a production MCP server backed by the official `@modelcontextprotocol/sdk`
 * (`McpServer` + `WebStandardStreamableHTTPServerTransport`) over the shared Prood
 * Tool Registry and Web-Standard HTTP/session boundary guard.
 */
export function createProodMcpServer(deps: ProodMcpServerDeps): McpHttpHandler {
  const registry = createProodMcpToolRegistry(deps);

  return createProodMcpHttpHandler(deps, {
    requiredScopes: registry.requiredScopes,
    async connectSession({ sessionAuth, onSessionInitialized, onSessionClosed }) {
      let currentAuth: ProodMcpSessionAuth | undefined = sessionAuth;

      const mcpServer = new McpServer(
        { name: "Prood MCP", version: "0.0.1" },
        { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS },
      );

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

      for (const registered of registry.tools) {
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
              if (isAuditBackpressureError(error)) {
                const bpErr = new McpToolExecutionError(
                  error.status,
                  error.code,
                  error.messageKey,
                  { details: error.details },
                );
                return {
                  isError: true,
                  content: [{ type: "text" as const, text: bpErr.message }],
                };
              }
              const masked = new McpToolExecutionError(
                500,
                "INTERNAL_ERROR",
                "error.generic",
              );
              return {
                isError: true,
                content: [{ type: "text" as const, text: masked.message }],
              };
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
