# MCP OAuth 2.1 Interoperability Record (PR 04, Phase 0 & Stage 5C `5C-01b`)

> v70 onward requires an explicit administrator [grant](mcp-control.md) in addition to OAuth. Tokens must identify the client with client_id or azp. Existing grants of user consent alone cannot release data.

## 1. Selected Package Versions (from `pnpm-lock.yaml`)
- `better-auth`: `1.7.28` (`^1.7.28`)
- `@better-auth/oauth-provider`: `1.7.28` (`^1.7.28`)
- `@modelcontextprotocol/sdk`: `1.32.2` (`^1.32.2`, production `/mcp` server via `@prood/integration-mcp-sdk` & evaluation/contract client; `fastmcp` removed in PR 42b / `5C-01b`)
- `jose`: `6.2.18` (`^6.0.0`)
- `zod`: `4.1.13` (`^4.1.13`)

## 2. Authorization Server & Resource Server Configuration
- **Issuer**: `${baseURL}/api/auth` (`jwt({ disableSettingJwtHeader: true })` + `oauthProvider(...)`)
- **MCP Protected Resource**: `${baseURL}/mcp`
- **Discovery Endpoints**:
  - `GET /.well-known/oauth-protected-resource` (RFC 9728)
  - `GET /.well-known/oauth-authorization-server` (RFC 8414)
- **Dynamic Client Registration**: Enabled (`allowDynamicClientRegistration: true`, `allowUnauthenticatedClientRegistration: true`, PKCE `S256` enforced by Better Auth).
- **Scopes**: `openid`, `profile`, `email`, `prood:read`, `prood:write` (`whoami` requires `prood:read`).
- **Enterprise Profile (`PROOD_AUTH_PROFILE=enterprise`, Stage 5C `5C-02` / `ADR-0014`)**:
  - Prood operates strictly as an external **OAuth 2.1 Resource Server**: `GET /.well-known/oauth-protected-resource` publishes `authorization_servers: [PROOD_OIDC_ISSUER]`, while local `/.well-known/oauth-authorization-server*`, `/api/auth/jwks`, and `/api/auth/oauth2/*` (DCR) are disabled.
  - `/mcp` validates external JWTs against the IdP's Discovery/JWKS (auto-refreshing on `kid` rotation) enforcing asymmetric algorithms, `iss`, `aud` (`PROOD_OIDC_MCP_AUDIENCE` / `mcpResource`), `resource`, `exp`, optional `acr`/`amr` MFA policy, `scope`/`scp` claims, `email_verified === true`, cross-IdP collision rejection, and DB `users.disabled_at` / `tokens_valid_after`.

## 3. Token Verification & Security Guarantees
- Every request to `/mcp` validates the `Origin` header (when `trustedOrigins` is configured and `Origin` is present) and verifies `Authorization: Bearer <jwt>` against cached Better Auth JWKS (`createLocalJWKSet`, refreshed on key miss / TTL) with strict `issuer`, `audience` inclusion (`mcpResource`), `typ: "at+jwt"`, and required `exp`/`sub` claims.
- DPoP-bound tokens (`cnf` claim), disabled OAuth clients, deleted `auth_user` subjects, and revoked/expired `auth_session` IDs (`sid`) fail with HTTP `401 invalid_token` and sanitized `WWW-Authenticate: Bearer resource_metadata="..."`.
- Valid tokens lacking `prood:read` or tool-required scopes fail in `createProodMcpHttpHandler` before dispatching to `McpServer` or mutating session auth, returning HTTP `403 insufficient_scope`.
- Active MCP sessions bind `ownerSubject` + `ownerClientId` to reject cross-user/cross-client session access (`403`), serialize in-session POST handling, cap sessions per principal (`20`) as well as globally (`1000`), and clean up `McpServer` + `WebStandardStreamableHTTPServerTransport` on `DELETE /mcp`, idle TTL, token expiration, and graceful shutdown.
- Verified MCP calls resolve `sub` -> `users` (`usr_*`) through `createMcpIdentityUseCase`, returning the same Prood user ID as Web `GET /api/v1/me` across both SQLite and PostgreSQL without allowing unverified email auto-linking to pre-existing accounts.

## 4. Release Notes (`5C-01b`: Official `@modelcontextprotocol/sdk` Production Switch)
- **Input Validation Error Wording (Known Wire Text Difference)**: Invalid tool input (`.strict()` unknown key or Zod type mismatch) continues to return HTTP `200` with JSON-RPC `result.isError: true`, now formatted by `@modelcontextprotocol/sdk` as `"MCP error -32602: Input validation error: Invalid arguments for tool <name>: ..."` instead of `fastmcp`'s `"Tool '<name>' parameter validation failed: ..."`.
- **`DELETE /mcp` Response Code**: Explicit session teardown (`DELETE /mcp`) returns HTTP `200` (previously `204` under `fastmcp`); subsequent reuse of the deleted `mcp-session-id` returns `404` as before.
- See [`docs/adr-0013-mcp-sdk-evaluation.md`](./adr-0013-mcp-sdk-evaluation.md) and [`docs/deployment-and-recovery.md`](./deployment-and-recovery.md) for BEFORE-removal OTel span parity evidence and rollback steps.
