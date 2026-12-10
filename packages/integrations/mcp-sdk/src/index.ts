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

const SAFE_BOUNDED_FIELDS = [
  "contractVersion",
  "id",
  "noteId",
  "taskId",
  "projectId",
  "workspaceId",
  "sectionId",
  "viewId",
  "commentId",
  "attachmentId",
  "version",
  "revision",
  "status",
  "updatedAt",
  "createdAt",
  "deletedAt",
  "title",
  "key",
  "slug",
  "idempotentReplay",
  "replayed",
] as const;

const BOUNDED_ENVELOPE_KEYS = [
  "note",
  "task",
  "project",
  "comment",
  "section",
  "view",
  "item",
  "data",
  "result",
  "template",
  "approval",
  "decision",
  "schedule",
  "rule",
  "webhook",
  "cycle",
] as const;

function pickBoundedScalarFields(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of SAFE_BOUNDED_FIELDS) {
    const val = source[field];
    if (typeof val === "string") {
      out[field] = val.length > 256 ? `${val.slice(0, 253)}...` : val;
    } else if (
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      out[field] = val;
    }
  }
  return out;
}

function buildBoundedMutationSuccessResponse(
  rawText: string,
  maxOutputBytes: number,
): string {
  const originalBytes = Buffer.byteLength(rawText, "utf8");
  let summary: Record<string, unknown> = {
    truncated: true,
    maxOutputBytes,
    originalBytes,
  };
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      summary = {
        ...pickBoundedScalarFields(record),
        ...summary,
      };
      for (const envelopeKey of BOUNDED_ENVELOPE_KEYS) {
        const nested = record[envelopeKey];
        if (nested && typeof nested === "object" && !Array.isArray(nested)) {
          const picked = pickBoundedScalarFields(
            nested as Record<string, unknown>,
          );
          if (Object.keys(picked).length > 0) {
            summary[envelopeKey] = picked;
          }
        }
      }
    }
  } catch {
    // Non-JSON mutation output falls back to bounded metadata wrapper.
  }
  const encoded = JSON.stringify(summary);
  if (Buffer.byteLength(encoded, "utf8") <= maxOutputBytes) {
    return encoded;
  }
  const minimal = JSON.stringify({
    truncated: true,
    maxOutputBytes,
    originalBytes,
  });
  return Buffer.byteLength(minimal, "utf8") <= maxOutputBytes
    ? minimal
    : "{}";
}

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
      let sessionClosed = false;
      const closeListeners = new Set<() => void>();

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
        cb: (
          args: Record<string, unknown>,
          extra?: { authInfo?: { extra?: Record<string, unknown> } },
        ) => Promise<{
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
          async (args, extra) => {
            const extraAuth = (
              extra?.authInfo?.extra as
                | { proodSessionAuth?: ProodMcpSessionAuth }
                | undefined
            )?.proodSessionAuth;
            const requestAuth = extraAuth ?? currentAuth;
            try {
              const text = await registered.execute(
                args ?? {},
                requestAuth,
              );
              if (
                Buffer.byteLength(text, "utf8") > registered.meta.maxOutputBytes
              ) {
                if (registered.meta.riskLevel === "read") {
                  const tooLarge = new McpToolExecutionError(
                    413,
                    "PAYLOAD_TOO_LARGE",
                    "error.payloadTooLarge",
                  );
                  return {
                    isError: true,
                    content: [{ type: "text" as const, text: tooLarge.message }],
                  };
                }
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: buildBoundedMutationSuccessResponse(
                        text,
                        registered.meta.maxOutputBytes,
                      ),
                    },
                  ],
                };
              }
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
              if (registered.meta.name !== "get_my_profile") {
                try {
                  const errSpan = deps.telemetry?.startSpan({
                    name: `mcp.tool.${registered.meta.name}`,
                    kind: "server",
                    attributes: { "prood.channel": "mcp" },
                  });
                  errSpan?.recordException(error);
                  errSpan?.end("error");
                } catch {
                  // telemetry failures must never fail MCP error handling
                }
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
        handleRequest(request, parsedBody, reqAuth) {
          if (sessionClosed) {
            return Promise.resolve(
              jsonRpcErrorResponse(404, -32001, "Session not found"),
            );
          }
          const activeAuth = reqAuth ?? currentAuth;
          const authInfo = activeAuth
            ? {
                token: "verified",
                clientId: activeAuth.clientId,
                scopes: [...activeAuth.scopes],
                extra: { proodSessionAuth: activeAuth },
              }
            : undefined;
          const transportPromise = transport.handleRequest(request, {
            ...(parsedBody !== undefined ? { parsedBody } : {}),
            ...(authInfo ? { authInfo } : {}),
          });
          void transportPromise.catch(() => undefined);
          return new Promise<Response>((resolve, reject) => {
            let settled = false;
            const onClose = () => {
              if (settled) return;
              settled = true;
              closeListeners.delete(onClose);
              resolve(jsonRpcErrorResponse(404, -32001, "Session not found"));
            };
            closeListeners.add(onClose);
            transportPromise.then(
              (response) => {
                closeListeners.delete(onClose);
                if (settled) return;
                settled = true;
                resolve(response);
              },
              (err) => {
                closeListeners.delete(onClose);
                if (settled) return;
                settled = true;
                reject(err);
              },
            );
          });
        },
        updateAuth(nextAuth) {
          currentAuth = nextAuth;
        },
        async close() {
          if (!sessionClosed) {
            sessionClosed = true;
            const listeners = [...closeListeners];
            closeListeners.clear();
            for (const listener of listeners) {
              listener();
            }
          }
          await Promise.allSettled([mcpServer.close(), transport.close()]);
        },
      };
    },
  });
}
