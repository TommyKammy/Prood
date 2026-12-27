import { APIError, createAuthMiddleware } from "better-auth/api";
import { betterAuth } from "better-auth";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { jwt } from "better-auth/plugins";
import {
  oauthProvider,
  oauthProviderAuthServerMetadata,
} from "@better-auth/oauth-provider";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import type {
  AuthCredentialIdentity,
  AuthCredentialUserInput,
  AuthPort,
  AuthSessionInfo,
  AuthUserTarget,
  McpTokenVerificationResult,
  McpTokenVerifier,
} from "@prood/application";
import { MCP_REQUIRED_WHOAMI_SCOPE } from "@prood/contracts";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";

export const DEFAULT_OAUTH_SCOPES = [
  "openid",
  "profile",
  "email",
  MCP_REQUIRED_WHOAMI_SCOPE,
  "prood:write",
] as const;

const JWKS_CACHE_TTL_MS = 60_000;
const DEFAULT_MAX_UNAUTHENTICATED_CLIENTS = 100;
const DEFAULT_UNUSED_CLIENT_TTL_MS = 86_400_000;
const DEFAULT_MAX_REGISTRATIONS_PER_WINDOW = 20;
const DEFAULT_DCR_WINDOW_MS = 900_000;

export interface DcrPolicyOptions {
  maxUnauthenticatedClients?: number;
  unusedClientTtlMs?: number;
  maxRegistrationsPerWindow?: number;
  windowMs?: number;
}

export interface BetterAuthAdapterOptions {
  db: KyselyBackedDatabaseClient;
  secret: string;
  baseURL: string;
  trustedOrigins?: string[];
  mcpResource?: string;
  extraValidAudiences?: string[];
  scopes?: string[];
  accessTokenExpiresIn?: number;
  clock?: { now(): Date };
  dcrPolicy?: DcrPolicyOptions;
}

export type BetterAuthCombinedAdapter = AuthPort & McpTokenVerifier;

function normalizeCredentialEmail(email: string): string {
  return email.trim().toLowerCase();
}

function createUniqueViolationError(message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = "UNIQUE_VIOLATION";
  return error;
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (
      code === "UNIQUE_VIOLATION" ||
      code === "SQLITE_CONSTRAINT_UNIQUE" ||
      code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
      code === "23505"
    ) {
      return true;
    }
  }
  return (
    error instanceof Error &&
    /(?:unique|duplicate|already exists)/i.test(error.message)
  );
}

function positiveIntegerOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  const normalized = Math.trunc(value);
  return normalized > 0 ? normalized : fallback;
}

function parseScopes(rawScope: unknown): string[] {
  if (typeof rawScope === "string") {
    return rawScope
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(rawScope)) {
    return rawScope.map((s) => String(s)).filter(Boolean);
  }
  return [];
}

function isJoseVerificationError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return (
    typeof code === "string" &&
    (code.startsWith("ERR_JW") || code.startsWith("ERR_JWS") || code.startsWith("ERR_JWE"))
  );
}

/**
 * Wraps Better Auth (Email + Password + OAuth 2.1 Provider + JWT/JWKS)
 * over Prood's shared Kysely DB connection.
 */
export function createBetterAuthAdapter(
  options: BetterAuthAdapterOptions,
): BetterAuthCombinedAdapter {
  const normalizedBaseUrl = options.baseURL.replace(/\/+$/, "");
  const mcpResource = options.mcpResource ?? `${normalizedBaseUrl}/mcp`;
  const scopes = options.scopes ?? [...DEFAULT_OAUTH_SCOPES];
  const configuredResources = Array.from(
    new Set([mcpResource, ...(options.extraValidAudiences ?? [])]),
  );
  const issuer = `${normalizedBaseUrl}/api/auth`;
  const clock = options.clock ?? { now: () => new Date() };
  const dcrPolicy = {
    maxUnauthenticatedClients: positiveIntegerOr(
      options.dcrPolicy?.maxUnauthenticatedClients,
      DEFAULT_MAX_UNAUTHENTICATED_CLIENTS,
    ),
    unusedClientTtlMs: positiveIntegerOr(
      options.dcrPolicy?.unusedClientTtlMs,
      DEFAULT_UNUSED_CLIENT_TTL_MS,
    ),
    maxRegistrationsPerWindow: positiveIntegerOr(
      options.dcrPolicy?.maxRegistrationsPerWindow,
      DEFAULT_MAX_REGISTRATIONS_PER_WINDOW,
    ),
    windowMs: positiveIntegerOr(
      options.dcrPolicy?.windowMs,
      DEFAULT_DCR_WINDOW_MS,
    ),
  };
  const unauthenticatedRegistrationTimes: number[] = [];
  let dcrQueue: Promise<void> = Promise.resolve();

  async function withDcrLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = dcrQueue;
    let release!: () => void;
    dcrQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function resolveAuthSubjects(
    target: AuthUserTarget,
  ): Promise<string[]> {
    const subjects = new Set<string>();
    for (const identity of target.identities) {
      if (identity.authSubject) {
        subjects.add(identity.authSubject);
      }
    }
    if (subjects.size === 0 && target.email) {
      const user = await options.db.kysely
        .selectFrom("auth_user")
        .select("id")
        .where("email", "=", normalizeCredentialEmail(target.email))
        .executeTakeFirst();
      if (user) {
        subjects.add(user.id);
      }
    }
    return Array.from(subjects);
  }

  interface ProodUserAccess {
    userId: string;
    disabledAt: string | null;
    tokensValidAfter: string | null;
  }

  async function findProodUserAccess(
    authSubject: string,
    email: string,
  ): Promise<ProodUserAccess | null> {
    const linked = await options.db.kysely
      .selectFrom("auth_identities")
      .innerJoin("users", "users.id", "auth_identities.user_id")
      .select([
        "users.id",
        "users.disabled_at",
        "users.tokens_valid_after",
      ])
      .where("auth_identities.auth_provider", "=", "better-auth")
      .where("auth_identities.auth_subject", "=", authSubject)
      .executeTakeFirst();
    const row =
      linked ??
      (await options.db.kysely
        .selectFrom("users")
        .select(["id", "disabled_at", "tokens_valid_after"])
        .where("email", "=", normalizeCredentialEmail(email))
        .executeTakeFirst());
    if (!row) {
      return null;
    }
    return {
      userId: row.id,
      disabledAt: row.disabled_at ?? null,
      tokensValidAfter: row.tokens_valid_after ?? null,
    };
  }

  async function isProodUserDisabled(
    authSubject: string,
    email: string,
  ): Promise<boolean> {
    const access = await findProodUserAccess(authSubject, email);
    return Boolean(access && access.disabledAt !== null);
  }

  async function pruneStaleUnauthenticatedDcrClients(
    olderThanIso: string,
  ): Promise<number> {
    const cutoffMs = new Date(olderThanIso).getTime();
    const candidates = await options.db.kysely
      .selectFrom("oauthClient")
      .select(["clientId", "createdAt"])
      .where("userId", "is", null)
      .execute();
    const staleClientIds: string[] = [];
    for (const candidate of candidates) {
      if (candidate.createdAt === null || candidate.createdAt === undefined) {
        continue;
      }
      const createdAtMs = new Date(candidate.createdAt).getTime();
      if (Number.isNaN(createdAtMs) || createdAtMs > cutoffMs) {
        continue;
      }
      staleClientIds.push(candidate.clientId);
    }
    if (staleClientIds.length === 0) {
      return 0;
    }
    const [consents, accessTokens, refreshTokens] = await Promise.all([
      options.db.kysely
        .selectFrom("oauthConsent")
        .select("clientId")
        .where("clientId", "in", staleClientIds)
        .execute(),
      options.db.kysely
        .selectFrom("oauthAccessToken")
        .select("clientId")
        .where("clientId", "in", staleClientIds)
        .execute(),
      options.db.kysely
        .selectFrom("oauthRefreshToken")
        .select("clientId")
        .where("clientId", "in", staleClientIds)
        .execute(),
    ]);
    const referenced = new Set<string>();
    for (const row of [...consents, ...accessTokens, ...refreshTokens]) {
      referenced.add(row.clientId);
    }
    const deletable = staleClientIds.filter((id) => !referenced.has(id));
    if (deletable.length === 0) {
      return 0;
    }
    const deleted = await options.db.kysely
      .deleteFrom("oauthClient")
      .where("clientId", "in", deletable)
      .where("userId", "is", null)
      .returning("clientId")
      .execute();
    return deleted.length;
  }

  async function countUnauthenticatedDcrClients(): Promise<number> {
    const row = await options.db.kysely
      .selectFrom("oauthClient")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("userId", "is", null)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  async function handleUnauthenticatedDcr(
    request: Request,
    executeRegistration: () => Promise<Response>,
  ): Promise<Response | null> {
    if (request.method !== "POST") {
      return null;
    }
    let pathname: string;
    try {
      pathname = new URL(request.url).pathname.replace(/\/+$/, "");
    } catch {
      return null;
    }
    if (pathname !== "/api/auth/oauth2/register") {
      return null;
    }
    let session: Awaited<
      ReturnType<typeof auth.api.getSession>
    > | null = null;
    try {
      session = await auth.api.getSession({ headers: request.headers });
    } catch {
      session = null;
    }
    if (
      session?.session &&
      session.user &&
      !(await isProodUserDisabled(session.user.id, session.user.email))
    ) {
      return null;
    }

    return withDcrLock(async () => {
      const nowMs = clock.now().getTime();
      await pruneStaleUnauthenticatedDcrClients(
        new Date(nowMs - dcrPolicy.unusedClientTtlMs).toISOString(),
      );

      const windowStartMs = nowMs - dcrPolicy.windowMs;
      while (
        unauthenticatedRegistrationTimes.length > 0 &&
        unauthenticatedRegistrationTimes[0]! <= windowStartMs
      ) {
        unauthenticatedRegistrationTimes.shift();
      }
      const activeClients = await countUnauthenticatedDcrClients();
      const rateLimited =
        unauthenticatedRegistrationTimes.length >=
          dcrPolicy.maxRegistrationsPerWindow ||
        activeClients >= dcrPolicy.maxUnauthenticatedClients;
      if (rateLimited) {
        const oldest = unauthenticatedRegistrationTimes[0];
        const retryAfterSeconds =
          oldest === undefined
            ? Math.max(1, Math.ceil(dcrPolicy.windowMs / 1000))
            : Math.max(1, Math.ceil((oldest + dcrPolicy.windowMs - nowMs) / 1000));
        return new Response(
          JSON.stringify({
            error: "too_many_requests",
            error_description:
              "Unauthenticated dynamic client registration limit exceeded",
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": String(retryAfterSeconds),
            },
          },
        );
      }
      unauthenticatedRegistrationTimes.push(nowMs);
      return executeRegistration();
    });
  }

  const auth = betterAuth({
    database: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: options.db.kysely.withPlugin({
        transformQuery: ({ node }) => node,
        // Existing clients may predate the registration policy. Never pass
        // remote key or logout targets from stored rows to the provider.
        async transformResult({ result }) {
          for (const row of result.rows) {
            if ("jwksUri" in row) row.jwksUri = null;
            if ("backchannelLogoutUri" in row) row.backchannelLogoutUri = null;
          }
          return result;
        },
      }) as any,
      type: options.db.driver,
    },
    secret: options.secret,
    baseURL: normalizedBaseUrl,
    trustedOrigins: options.trustedOrigins,
    hooks: {
      before: createAuthMiddleware(async ({ body }) => {
        if (body?.jwks_uri != null || body?.backchannel_logout_uri != null) {
          throw new APIError("BAD_REQUEST", { message: "Remote client services are unsupported" });
        }
      }),
    },
    disabledPaths: ["/token"],
    emailAndPassword: {
      enabled: true,
    },
    user: {
      modelName: "auth_user",
    },
    session: {
      modelName: "auth_session",
    },
    account: {
      modelName: "auth_account",
    },
    verification: {
      modelName: "auth_verification",
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      oauthProvider({
        loginPage: "/",
        consentPage: "/oauth/consent",
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes,
        validAudiences: configuredResources,
        resources: configuredResources,
        clientRegistrationDefaultResources: configuredResources,
        clientRegistrationDefaultScopes: scopes,
        clientRegistrationAllowedScopes: scopes,
        enforcePerClientResources: false,
        ...(options.accessTokenExpiresIn !== undefined
          ? { accessTokenExpiresIn: options.accessTokenExpiresIn }
          : {}),
        allowInsecureRedirectUri: (url) =>
          url.protocol === "http:" &&
          (url.hostname === "127.0.0.1" ||
            url.hostname === "localhost" ||
            url.hostname === "::1" ||
            url.hostname === "[::1]"),
      }),
    ],
  });

  const authServerMetadataHandler = oauthProviderAuthServerMetadata(auth);

  let cachedJwks: ReturnType<typeof createLocalJWKSet> | null = null;
  let cachedJwksExpiresAtMs = 0;
  let cachedExpectedIssuer: string | null = null;

  async function getLocalJwks(
    forceRefresh = false,
  ): Promise<ReturnType<typeof createLocalJWKSet>> {
    const nowMs = Date.now();
    if (!forceRefresh && cachedJwks && nowMs < cachedJwksExpiresAtMs) {
      return cachedJwks;
    }
    const jwksResponse = await auth.handler(
      new Request(`${normalizedBaseUrl}/api/auth/jwks`, { method: "GET" }),
    );
    if (!jwksResponse.ok) {
      throw new Error(`Failed to load local JWKS (${jwksResponse.status})`);
    }
    const jwksBody = (await jwksResponse.json()) as JSONWebKeySet;
    cachedJwks = createLocalJWKSet(jwksBody);
    cachedJwksExpiresAtMs = nowMs + JWKS_CACHE_TTL_MS;
    return cachedJwks;
  }

  async function getAuthorizationServerMetadata(): Promise<Record<string, unknown>> {
    const res = await authServerMetadataHandler(
      new Request(`${normalizedBaseUrl}/.well-known/oauth-authorization-server`, {
        method: "GET",
      }),
    );
    return (await res.json()) as Record<string, unknown>;
  }

  async function getExpectedIssuer(): Promise<string> {
    if (cachedExpectedIssuer) {
      return cachedExpectedIssuer;
    }
    const metadata = await getAuthorizationServerMetadata();
    cachedExpectedIssuer =
      typeof metadata.issuer === "string" ? metadata.issuer : issuer;
    return cachedExpectedIssuer;
  }

  return {
    async handler(request: Request): Promise<Response> {
      const dcrResponse = await handleUnauthenticatedDcr(request, () =>
        auth.handler(request),
      );
      if (dcrResponse) {
        return dcrResponse;
      }
      return auth.handler(request);
    },

    async getSession(headers: Headers): Promise<AuthSessionInfo | null> {
      const result = await auth.api.getSession({ headers });
      if (!result || !result.session || !result.user) {
        return null;
      }
      if (
        await isProodUserDisabled(result.user.id, result.user.email)
      ) {
        return null;
      }
      const rawExpiresAt = result.session.expiresAt as Date | string;
      const expiresAt =
        rawExpiresAt instanceof Date
          ? rawExpiresAt.toISOString()
          : String(rawExpiresAt);

      return {
        sessionId: result.session.id,
        authProvider: "better-auth",
        authSubject: result.user.id,
        email: result.user.email,
        emailVerified: Boolean(result.user.emailVerified),
        name: result.user.name,
        expiresAt,
      };
    },

    async createCredentialUser(
      input: AuthCredentialUserInput,
    ): Promise<AuthCredentialIdentity> {
      const email = normalizeCredentialEmail(input.email);
      const nowIso = clock.now().toISOString();
      const userId = globalThis.crypto.randomUUID();
      const passwordHash = await hashPassword(input.password);
      const emailVerified = options.db.driver === "sqlite" ? 1 : true;
      try {
        await options.db.kysely
          .insertInto("auth_user")
          .values({
            id: userId,
            name: input.displayName,
            email,
            emailVerified,
            image: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .execute();
        await options.db.kysely
          .insertInto("auth_account")
          .values({
            id: globalThis.crypto.randomUUID(),
            accountId: userId,
            providerId: "credential",
            userId,
            accessToken: null,
            refreshToken: null,
            idToken: null,
            accessTokenExpiresAt: null,
            refreshTokenExpiresAt: null,
            scope: null,
            password: passwordHash,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .execute();
      } catch (error) {
        try {
          await options.db.kysely
            .deleteFrom("auth_user")
            .where("id", "=", userId)
            .execute();
        } catch {
          // Best-effort rollback of the partially created auth user.
        }
        if (isUniqueViolation(error)) {
          throw createUniqueViolationError(
            `Credential user already exists for ${email}`,
          );
        }
        throw error;
      }
      return { authProvider: "better-auth", authSubject: userId };
    },

    async deleteCredentialUser(authSubject: string): Promise<void> {
      await options.db.kysely
        .deleteFrom("auth_user")
        .where("id", "=", authSubject)
        .execute();
    },

    async setUserPassword(
      target: AuthUserTarget,
      newPassword: string,
    ): Promise<void> {
      const subjects = await resolveAuthSubjects(target);
      if (subjects.length === 0) {
        return;
      }
      const nowIso = clock.now().toISOString();
      const passwordHash = await hashPassword(newPassword);
      for (const subject of subjects) {
        const updated = await options.db.kysely
          .updateTable("auth_account")
          .set({ password: passwordHash, updatedAt: nowIso })
          .where("userId", "=", subject)
          .where("providerId", "=", "credential")
          .returning("id")
          .execute();
        if (updated.length === 0) {
          await options.db.kysely
            .insertInto("auth_account")
            .values({
              id: globalThis.crypto.randomUUID(),
              accountId: subject,
              providerId: "credential",
              userId: subject,
              accessToken: null,
              refreshToken: null,
              idToken: null,
              accessTokenExpiresAt: null,
              refreshTokenExpiresAt: null,
              scope: null,
              password: passwordHash,
              createdAt: nowIso,
              updatedAt: nowIso,
            })
            .execute();
        }
      }
    },

    async revokeUserSessions(target: AuthUserTarget): Promise<void> {
      const subjects = await resolveAuthSubjects(target);
      if (subjects.length === 0) {
        return;
      }
      const nowIso = clock.now().toISOString();
      await options.db.kysely
        .updateTable("oauthRefreshToken")
        .set({ revoked: nowIso })
        .where("userId", "in", subjects)
        .execute();
      await options.db.kysely
        .updateTable("oauthAccessToken")
        .set({ revoked: nowIso })
        .where("userId", "in", subjects)
        .execute();
      await options.db.kysely
        .deleteFrom("auth_session")
        .where("userId", "in", subjects)
        .execute();
      await options.db.kysely
        .updateTable("users")
        .set({ tokens_valid_after: nowIso, updated_at: nowIso })
        .where("id", "=", target.userId)
        .where((eb) =>
          eb.or([
            eb("tokens_valid_after", "is", null),
            eb("tokens_valid_after", "<", nowIso),
          ]),
        )
        .execute();
    },

    pruneStaleUnauthenticatedDcrClients,

    countUnauthenticatedDcrClients,

    getProtectedResourceMetadata(): Record<string, unknown> {
      return {
        resource: mcpResource,
        authorization_servers: [issuer],
        scopes_supported: scopes,
        bearer_methods_supported: ["header"],
      };
    },

    getAuthorizationServerMetadata,

    async verifyBearerToken(
      headers: Headers,
      verifyOptions?: { requiredScopes?: string[] },
    ): Promise<McpTokenVerificationResult> {
      const authHeader = headers.get("authorization");
      if (!authHeader) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Missing Authorization header",
        };
      }

      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (!match?.[1]) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Authorization header must use Bearer scheme",
        };
      }
      const rawToken = match[1].trim();

      let verifiedPayload: Record<string, unknown>;
      try {
        const expectedIssuer = await getExpectedIssuer();
        let jwks = await getLocalJwks();
        try {
          const { payload } = await jwtVerify(rawToken, jwks, {
            issuer: expectedIssuer,
            audience: mcpResource,
            typ: "at+jwt",
            requiredClaims: ["exp", "sub"],
          });
          verifiedPayload = payload as Record<string, unknown>;
        } catch (verifyErr) {
          if (
            (verifyErr as { code?: unknown })?.code === "ERR_JWKS_NO_MATCHING_KEY"
          ) {
            jwks = await getLocalJwks(true);
            const { payload } = await jwtVerify(rawToken, jwks, {
              issuer: expectedIssuer,
              audience: mcpResource,
              typ: "at+jwt",
              requiredClaims: ["exp", "sub"],
            });
            verifiedPayload = payload as Record<string, unknown>;
          } else {
            throw verifyErr;
          }
        }
      } catch (error) {
        if (isJoseVerificationError(error)) {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description:
              error instanceof Error ? error.message : "Invalid or expired token",
          };
        }
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Token verification failed",
        };
      }

      if (verifiedPayload.cnf !== undefined) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Sender-constrained DPoP tokens cannot be used as Bearer tokens",
        };
      }

      const subject =
        typeof verifiedPayload.sub === "string" ? verifiedPayload.sub : "";
      if (!subject) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Access token missing sub claim",
        };
      }

      const tokenScopes = parseScopes(verifiedPayload.scope);
      const requiredScopes = verifyOptions?.requiredScopes ?? [];
      const missingScopes = requiredScopes.filter(
        (scope) => !tokenScopes.includes(scope),
      );
      if (missingScopes.length > 0) {
        const requiredScope = missingScopes.join(" ");
        return {
          ok: false,
          status: 403,
          error: "insufficient_scope",
          description: `Missing required scope: ${requiredScope}`,
          requiredScope,
        };
      }

      let authUser:
        | { email: string; name: string; emailVerified: number | boolean }
        | undefined;
      try {
        authUser = await options.db.kysely
          .selectFrom("auth_user")
          .select(["email", "name", "emailVerified"])
          .where("id", "=", subject)
          .executeTakeFirst();

        if (!authUser) {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description: "Access token subject is no longer active",
          };
        }

        const proodUser = await findProodUserAccess(
          subject,
          authUser.email,
        );
        if (proodUser?.disabledAt != null) {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description: "User account is disabled",
          };
        }

        const tokenSid =
          typeof verifiedPayload.sid === "string" ? verifiedPayload.sid : "";
        if (tokenSid) {
          const authSession = await options.db.kysely
            .selectFrom("auth_session")
            .select(["id", "expiresAt", "createdAt"])
            .where("id", "=", tokenSid)
            .executeTakeFirst();
          if (
            !authSession ||
            new Date(authSession.expiresAt).getTime() <= Date.now()
          ) {
            return {
              ok: false,
              status: 401,
              error: "invalid_token",
              description: "Session has been revoked or expired",
            };
          }
          if (proodUser?.tokensValidAfter != null) {
            const validAfterMs = Date.parse(proodUser.tokensValidAfter);
            const sessionCreatedMs = new Date(authSession.createdAt).getTime();
            if (
              !Number.isFinite(validAfterMs) ||
              !Number.isFinite(sessionCreatedMs) ||
              sessionCreatedMs <= validAfterMs
            ) {
              return {
                ok: false,
                status: 401,
                error: "invalid_token",
                description: "Access token has been revoked",
              };
            }
          }
        } else if (proodUser?.tokensValidAfter != null) {
          const validAfterMs = Date.parse(proodUser.tokensValidAfter);
          const issuedAt = verifiedPayload.iat;
          if (
            !Number.isFinite(validAfterMs) ||
            typeof issuedAt !== "number" ||
            !Number.isFinite(issuedAt) ||
            issuedAt * 1000 <= validAfterMs
          ) {
            return {
              ok: false,
              status: 401,
              error: "invalid_token",
              description: "Access token has been revoked",
            };
          }
        }

        const oauthAccessToken = await options.db.kysely
          .selectFrom("oauthAccessToken")
          .select(["revoked"])
          .where("token", "=", rawToken)
          .executeTakeFirst();
        if (oauthAccessToken && oauthAccessToken.revoked != null) {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description: "Access token has been revoked",
          };
        }

        const clientIdForLookup =
          typeof verifiedPayload.client_id === "string"
            ? verifiedPayload.client_id
            : typeof verifiedPayload.azp === "string"
              ? verifiedPayload.azp
              : "";
        if (clientIdForLookup) {
          const oauthClient = await options.db.kysely
            .selectFrom("oauthClient")
            .select(["clientId", "disabled"])
            .where("clientId", "=", clientIdForLookup)
            .executeTakeFirst();
          if (!oauthClient || Boolean(oauthClient.disabled)) {
            return {
              ok: false,
              status: 401,
              error: "invalid_token",
              description: "OAuth client is disabled or revoked",
            };
          }
        }
      } catch {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Token verification failed",
        };
      }

      const clientId =
        typeof verifiedPayload.client_id === "string"
          ? verifiedPayload.client_id
          : typeof verifiedPayload.azp === "string"
            ? verifiedPayload.azp
            : "";
      if (!clientId) {
        return { ok: false, status: 401, error: "invalid_token", description: "Missing OAuth client ID" };
      }

      const audience = Array.isArray(verifiedPayload.aud)
        ? verifiedPayload.aud.map(String)
        : typeof verifiedPayload.aud === "string"
          ? verifiedPayload.aud
          : mcpResource;

      return {
        ok: true,
        token: {
          subject,
          clientId,
          scopes: tokenScopes,
          audience,
          expiresAt:
            typeof verifiedPayload.exp === "number" ? verifiedPayload.exp : 0,
          issuer:
            typeof verifiedPayload.iss === "string"
              ? verifiedPayload.iss
              : issuer,
          email: authUser.email,
          emailVerified: Boolean(authUser.emailVerified),
          name: authUser.name,
        },
      };
    },
  };
}

/**
 * Verifies local credential passwords for Enterprise break-glass instance-admin
 * authentication against `auth_user` + `auth_account` (`providerId = "credential"`).
 */
export function createBetterAuthBreakGlassVerifier(
  db: KyselyBackedDatabaseClient,
) {
  return async (
    email: string,
    password: string,
  ): Promise<
    { ok: true; authSubject: string; displayName?: string } | { ok: false }
  > => {
    const normalized = normalizeCredentialEmail(email);
    const authUser = await db.kysely
      .selectFrom("auth_user")
      .select(["id", "name"])
      .where("email", "=", normalized)
      .executeTakeFirst();
    if (!authUser) {
      return { ok: false };
    }
    const account = await db.kysely
      .selectFrom("auth_account")
      .select(["password"])
      .where("userId", "=", authUser.id)
      .where("providerId", "=", "credential")
      .executeTakeFirst();
    if (!account?.password) {
      return { ok: false };
    }
    const matched = await verifyPassword({
      hash: account.password,
      password,
    });
    if (!matched) {
      return { ok: false };
    }
    return {
      ok: true,
      authSubject: authUser.id,
      displayName: authUser.name,
    };
  };
}
