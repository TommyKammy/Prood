import type { McpHttpHandler, McpVerifiedToken } from "@prood/application";
import type { ProodMcpServerDeps, ProodMcpSessionAuth } from "./types.js";

const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_SESSIONS = 1000;
const DEFAULT_MAX_SESSIONS_PER_PRINCIPAL = 20;

export function sanitizeHeaderValue(value: string): string {
  return value
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "'")
    .trim();
}

export function buildUnauthorizedResponse(
  status: 401 | 403,
  error: "invalid_token" | "insufficient_scope",
  description: string,
  resourceMetadataUrl: string,
  requiredScope?: string,
): Response {
  const safeDesc = sanitizeHeaderValue(description);
  const parts = [
    `Bearer resource_metadata="${sanitizeHeaderValue(resourceMetadataUrl)}"`,
    `error="${error}"`,
    `error_description="${safeDesc}"`,
  ];
  if (requiredScope) {
    parts.push(`scope="${sanitizeHeaderValue(requiredScope)}"`);
  }
  return new Response(
    JSON.stringify({
      error,
      error_description: description,
      ...(requiredScope ? { scope: requiredScope } : {}),
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "www-authenticate": parts.join(", "),
      },
    },
  );
}

export function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

export interface McpSessionTransportHandle {
  handleRequest(request: Request, parsedBody?: unknown): Promise<Response>;
  updateAuth(sessionAuth: ProodMcpSessionAuth): void;
  checkSecondaryScopes?(
    parsedBody: unknown,
    resourceMetadataUrl: string,
  ): Response | null;
  close(): Promise<void>;
}

export interface McpTransportDriver {
  readonly requiredScopes: ReadonlyMap<string, readonly string[]>;
  connectSession(input: {
    sessionAuth: ProodMcpSessionAuth;
    onSessionInitialized(sessionId: string): void;
    onSessionClosed(sessionId: string): void;
  }): Promise<McpSessionTransportHandle>;
}

interface ActiveSessionEntry {
  ownerSubject: string;
  ownerClientId: string;
  handle: McpSessionTransportHandle;
  lastActivityAtMs: number;
  tokenExpiresAtMs: number;
  closed: boolean;
  queue: Promise<void>;
}

/**
 * Shared, transport-independent Web-Standard Streamable HTTP boundary & session guard
 * verifying Origin headers, OAuth bearer tokens, per-tool scopes, principal isolation,
 * per-session serialized execution, idle/token expiration eviction, and capacity caps.
 */
export function createProodMcpHttpHandler(
  deps: ProodMcpServerDeps,
  driver: McpTransportDriver,
): McpHttpHandler {
  const sessionIdleTtlMs = Math.max(
    1,
    Math.trunc(deps.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS),
  );
  const maxActiveSessions = Math.max(
    1,
    Math.trunc(deps.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS),
  );
  const maxSessionsPerPrincipal = Math.min(
    maxActiveSessions,
    Math.max(
      1,
      Math.trunc(
        deps.maxSessionsPerPrincipal ?? DEFAULT_MAX_SESSIONS_PER_PRINCIPAL,
      ),
    ),
  );

  const trustedOriginSet = deps.trustedOrigins
    ? new Set(
        deps.trustedOrigins
          .map((origin) => {
            try {
              return new URL(origin).origin;
            } catch {
              return origin.replace(/\/+$/, "");
            }
          })
          .filter(Boolean),
      )
    : null;

  const resourceUrl = new URL(deps.resource);
  const resourceMetadataUrl = `${resourceUrl.origin}/.well-known/oauth-protected-resource`;
  const activeSessions = new Map<string, ActiveSessionEntry>();

  async function closeSessionEntry(entry: ActiveSessionEntry): Promise<void> {
    if (entry.closed) {
      return;
    }
    entry.closed = true;
    await entry.handle.close();
  }

  function collectExpiredEvictions(nowMs: number): ActiveSessionEntry[] {
    const evicted: ActiveSessionEntry[] = [];
    for (const [sid, entry] of activeSessions) {
      const idleExpired = nowMs - entry.lastActivityAtMs >= sessionIdleTtlMs;
      const tokenExpired =
        entry.tokenExpiresAtMs > 0 && nowMs >= entry.tokenExpiresAtMs;
      if (idleExpired || tokenExpired) {
        activeSessions.delete(sid);
        evicted.push(entry);
      }
    }
    return evicted;
  }

  function collectCapacityEvictions(
    nowMs: number,
    ownerSubject: string,
    ownerClientId: string,
  ): ActiveSessionEntry[] {
    const evicted = collectExpiredEvictions(nowMs);

    const principalEntries: Array<[string, ActiveSessionEntry]> = [];
    for (const [sid, entry] of activeSessions) {
      if (
        entry.ownerSubject === ownerSubject &&
        entry.ownerClientId === ownerClientId
      ) {
        principalEntries.push([sid, entry]);
      }
    }
    const maxAllowedForPrincipal = Math.max(0, maxSessionsPerPrincipal - 1);
    while (principalEntries.length > maxAllowedForPrincipal) {
      const oldest = principalEntries.shift();
      if (!oldest) {
        break;
      }
      activeSessions.delete(oldest[0]);
      evicted.push(oldest[1]);
    }

    const maxAllowedGlobal = Math.max(0, maxActiveSessions - 1);
    while (activeSessions.size > maxAllowedGlobal) {
      const oldest = activeSessions.entries().next().value;
      if (!oldest) {
        break;
      }
      activeSessions.delete(oldest[0]);
      evicted.push(oldest[1]);
    }
    return evicted;
  }

  async function evictExpiredSessions(nowMs: number): Promise<void> {
    const evicted = collectExpiredEvictions(nowMs);
    if (evicted.length > 0) {
      await Promise.allSettled(evicted.map(closeSessionEntry));
    }
  }

  function touchSession(
    sessionId: string,
    entry: ActiveSessionEntry,
    nowMs: number,
    token: McpVerifiedToken,
  ): void {
    entry.lastActivityAtMs = nowMs;
    entry.tokenExpiresAtMs = token.expiresAt > 0 ? token.expiresAt * 1000 : 0;
    activeSessions.delete(sessionId);
    activeSessions.set(sessionId, entry);
  }

  function checkTokenScopes(
    parsedBody: unknown,
    tokenScopes: readonly string[],
  ): Response | null {
    const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") {
        continue;
      }
      const record = msg as { method?: unknown; params?: { name?: unknown } };
      if (
        record.method === "tools/call" &&
        typeof record.params?.name === "string"
      ) {
        const required = driver.requiredScopes.get(record.params.name);
        if (required && required.length > 0) {
          const missing = required.filter(
            (scope) => !tokenScopes.includes(scope),
          );
          if (missing.length > 0) {
            const requiredScope = missing.join(" ");
            return buildUnauthorizedResponse(
              403,
              "insufficient_scope",
              `Insufficient scope: ${requiredScope} required`,
              resourceMetadataUrl,
              requiredScope,
            );
          }
        }
      }
    }
    return null;
  }

  function enqueueSessionWork<T>(
    entry: ActiveSessionEntry,
    work: () => Promise<T>,
  ): Promise<T> {
    const next = entry.queue.then(work, work);
    entry.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    async handleRequest(request: Request): Promise<Response> {
      const requestPath = (() => {
        try {
          return new URL(request.url).pathname;
        } catch {
          return "/mcp";
        }
      })();
      const notifyAuthFailure = async (
        reasonCode: string,
        detail?: string,
      ): Promise<void> => {
        if (!deps.onAuthFailure) {
          return;
        }
        try {
          await deps.onAuthFailure({ path: requestPath, reasonCode, detail });
        } catch {
          // Preserve HTTP auth response if audit recording fails
        }
      };

      const originHeader = request.headers.get("origin");
      if (originHeader && trustedOriginSet && trustedOriginSet.size > 0) {
        let normalizedOrigin = originHeader;
        try {
          normalizedOrigin = new URL(originHeader).origin;
        } catch {
          await notifyAuthFailure("INVALID_ORIGIN", "Malformed Origin header");
          return jsonRpcErrorResponse(403, -32003, "Invalid Origin header");
        }
        if (!trustedOriginSet.has(normalizedOrigin)) {
          await notifyAuthFailure("ORIGIN_NOT_ALLOWED", normalizedOrigin);
          return jsonRpcErrorResponse(403, -32003, "Origin not allowed");
        }
      }

      const nowMs = deps.clock.now().getTime();
      await evictExpiredSessions(nowMs);

      const authResult = await deps.tokenVerifier.verifyBearerToken(
        request.headers,
      );
      if (!authResult.ok) {
        await notifyAuthFailure(
          authResult.error.toUpperCase(),
          authResult.description,
        );
        return buildUnauthorizedResponse(
          authResult.status,
          authResult.error,
          authResult.description,
          resourceMetadataUrl,
          authResult.requiredScope,
        );
      }

      const sessionAuth: ProodMcpSessionAuth = {
        ...authResult.token,
      };
      const sessionId = request.headers.get("mcp-session-id");

      if (request.method === "POST") {
        let parsedBody: unknown;
        try {
          const text = await request.text();
          parsedBody = text ? JSON.parse(text) : undefined;
        } catch {
          return jsonRpcErrorResponse(400, -32700, "Parse error");
        }

        if (sessionId) {
          const existing = activeSessions.get(sessionId);
          if (!existing || existing.closed) {
            return jsonRpcErrorResponse(404, -32001, "Session not found");
          }
          if (
            existing.ownerSubject !== authResult.token.subject ||
            existing.ownerClientId !== authResult.token.clientId
          ) {
            await notifyAuthFailure(
              "SESSION_PRINCIPAL_MISMATCH",
              "Session belongs to a different principal",
            );
            return jsonRpcErrorResponse(
              403,
              -32003,
              "Session belongs to a different principal",
            );
          }
          const earlyScopeError = checkTokenScopes(
            parsedBody,
            authResult.token.scopes,
          );
          if (earlyScopeError) {
            await notifyAuthFailure("INSUFFICIENT_SCOPE", "Missing tool scope");
            return earlyScopeError;
          }

          return enqueueSessionWork(existing, async () => {
            if (existing.closed || activeSessions.get(sessionId) !== existing) {
              return jsonRpcErrorResponse(404, -32001, "Session not found");
            }
            const reqNowMs = deps.clock.now().getTime();
            touchSession(sessionId, existing, reqNowMs, authResult.token);
            existing.handle.updateAuth(sessionAuth);
            const scopeError = existing.handle.checkSecondaryScopes?.(
              parsedBody,
              resourceMetadataUrl,
            );
            if (scopeError) {
              await notifyAuthFailure(
                "INSUFFICIENT_SCOPE",
                "Missing tool scope",
              );
              return scopeError;
            }
            return existing.handle.handleRequest(request, parsedBody);
          });
        }

        const earlyScopeError = checkTokenScopes(
          parsedBody,
          authResult.token.scopes,
        );
        if (earlyScopeError) {
          await notifyAuthFailure("INSUFFICIENT_SCOPE", "Missing tool scope");
          return earlyScopeError;
        }

        let handle: McpSessionTransportHandle | undefined;
        let initializedSessionId: string | undefined;
        const pendingEvictionCloses: Promise<void>[] = [];

        handle = await driver.connectSession({
          sessionAuth,
          onSessionInitialized: (newSessionId) => {
            initializedSessionId = newSessionId;
            const callbackNowMs = deps.clock.now().getTime();
            const overflow = collectCapacityEvictions(
              callbackNowMs,
              authResult.token.subject,
              authResult.token.clientId,
            );
            for (const entry of overflow) {
              pendingEvictionCloses.push(closeSessionEntry(entry));
            }
            if (handle) {
              activeSessions.set(newSessionId, {
                ownerSubject: authResult.token.subject,
                ownerClientId: authResult.token.clientId,
                handle,
                lastActivityAtMs: callbackNowMs,
                tokenExpiresAtMs:
                  authResult.token.expiresAt > 0
                    ? authResult.token.expiresAt * 1000
                    : 0,
                closed: false,
                queue: Promise.resolve(),
              });
            }
          },
          onSessionClosed: (closedSessionId) => {
            const entry = activeSessions.get(closedSessionId);
            activeSessions.delete(closedSessionId);
            if (entry) {
              pendingEvictionCloses.push(closeSessionEntry(entry));
            }
          },
        });

        const scopeError = handle.checkSecondaryScopes?.(
          parsedBody,
          resourceMetadataUrl,
        );
        if (scopeError) {
          await notifyAuthFailure("INSUFFICIENT_SCOPE", "Missing tool scope");
          await handle.close();
          return scopeError;
        }

        try {
          return await handle.handleRequest(request, parsedBody);
        } finally {
          if (pendingEvictionCloses.length > 0) {
            await Promise.allSettled(pendingEvictionCloses);
          }
          if (!initializedSessionId) {
            await handle.close();
          }
        }
      }

      if (!sessionId) {
        return jsonRpcErrorResponse(
          400,
          -32000,
          "Missing mcp-session-id header",
        );
      }

      const existing = activeSessions.get(sessionId);
      if (!existing || existing.closed) {
        return jsonRpcErrorResponse(404, -32001, "Session not found");
      }
      if (
        existing.ownerSubject !== authResult.token.subject ||
        existing.ownerClientId !== authResult.token.clientId
      ) {
        await notifyAuthFailure(
          "SESSION_PRINCIPAL_MISMATCH",
          "Session belongs to a different principal",
        );
        return jsonRpcErrorResponse(
          403,
          -32003,
          "Session belongs to a different principal",
        );
      }

      touchSession(sessionId, existing, nowMs, authResult.token);
      existing.handle.updateAuth(sessionAuth);
      const response = await existing.handle.handleRequest(request);
      if (request.method === "DELETE") {
        activeSessions.delete(sessionId);
        await closeSessionEntry(existing);
      }
      return response;
    },

    async close(): Promise<void> {
      const entries = Array.from(activeSessions.values());
      activeSessions.clear();
      if (entries.length > 0) {
        await Promise.allSettled(entries.map(closeSessionEntry));
      }
    },
  };
}
