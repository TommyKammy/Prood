import { FastMCP, UserError } from "fastmcp";
import { WebStreamableHTTPServerTransport } from "fastmcp/edge";
import type { McpHttpHandler } from "@prood/application";
import {
  buildUnauthorizedResponse,
  createProodMcpHttpHandler,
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

export {
  createProodMcpHttpHandler,
  createProodMcpToolRegistry,
  MCP_TOOL_CATALOG,
  MCP_TOOL_REQUIRED_SCOPES,
  MCP_WITHHELD_TOOLS,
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
};
export {
  buildUnauthorizedResponse,
  jsonRpcErrorResponse,
  sanitizeHeaderValue,
  type McpSessionTransportHandle,
  type McpTransportDriver,
} from "./http-session-guard.js";

/**
 * Creates a FastMCP server exposing Prood tools over Web-Standard Streamable HTTP,
 * verifying Origin headers, OAuth bearer tokens, per-tool scopes, principal isolation,
 * and bounded session retention.
 */
export function createProodMcpServer(deps: ProodMcpServerDeps): McpHttpHandler {
  const registry = createProodMcpToolRegistry(deps);

  const server = new FastMCP<ProodMcpSessionAuth>({
    name: "Prood MCP",
    version: "0.0.1",
    // Enables FastMCP's authRequired enforcement for `scopes` checks.
    authenticate: async () => undefined,
  });

  for (const registered of registry.tools) {
    server.addTool({
      name: registered.meta.name,
      description: registered.meta.description,
      parameters: registered.parameters,
      scopes: [...registered.meta.requiredScopes],
      annotations: registered.meta.annotations,
      execute: async (args, context) => {
        try {
          return await registered.execute(
            args as Record<string, unknown>,
            context.session,
          );
        } catch (error) {
          if (error instanceof McpToolExecutionError) {
            throw new UserError(error.message);
          }
          throw error;
        }
      },
    });
  }

  return createProodMcpHttpHandler(deps, {
    requiredScopes: registry.requiredScopes,
    async connectSession({ sessionAuth, onSessionInitialized, onSessionClosed }) {
      const transport = new WebStreamableHTTPServerTransport({
        sessionIdGenerator: () => globalThis.crypto.randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: onSessionInitialized,
        onsessionclosed: onSessionClosed,
      });
      const session = await server.connect(transport, sessionAuth);

      return {
        handleRequest(request, parsedBody) {
          return transport.handleRequest(request, parsedBody);
        },
        updateAuth(nextAuth) {
          session.updateAuth(nextAuth);
        },
        checkSecondaryScopes(parsedBody, resourceMetadataUrl) {
          const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
          for (const msg of messages) {
            const challenge = session.scopeChallengeFor(msg);
            if (challenge) {
              const requiredScope = challenge.scopes.join(" ");
              return buildUnauthorizedResponse(
                403,
                "insufficient_scope",
                challenge.description ||
                  `Missing required scope: ${requiredScope}`,
                resourceMetadataUrl,
                requiredScope,
              );
            }
          }
          return null;
        },
        async close() {
          await Promise.allSettled([session.close(), transport.close()]);
        },
      };
    },
  });
}
