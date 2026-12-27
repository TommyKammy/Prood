import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_WRITE_SCOPE,
  type ApiErrorCode,
} from "@prood/contracts";
import {
  createIdentityUseCases,
  isEmailVerificationRequiredError,
  isIdentityConflictError,
  isUserDisabledError,
  type AuthPort,
  type AuthSessionInfo,
  type AuthUserTarget,
  type IdGenerator,
  type McpTokenVerificationResult,
  type McpTokenVerifier,
  type UnitOfWork,
  type UserRecord,
} from "@prood/application";
import { normalizeEmail, type UserId } from "@prood/domain";
import {
  createLocalJWKSet,
  jwtVerify,
  SignJWT,
  type JSONWebKeySet,
} from "jose";
import {
  assertValidExternalUrl,
  isLoopbackExternalUrl,
  resolveAuthProfileFromEnv,
  resolveEnterpriseOidcConfigFromEnv,
  type EnterpriseBreakGlassConfig,
  type EnterpriseOidcConfig,
  type OidcTokenEndpointAuthMethod,
} from "./config.js";

export {
  assertValidExternalUrl,
  isLoopbackExternalUrl,
  resolveAuthProfileFromEnv,
  resolveEnterpriseOidcConfigFromEnv,
  type EnterpriseBreakGlassConfig,
  type EnterpriseOidcConfig,
  type OidcTokenEndpointAuthMethod,
};

const JWKS_CACHE_TTL_MS = 60_000;
const JWKS_FORCED_REFRESH_COOLDOWN_MS = 10_000;
const DISCOVERY_CACHE_TTL_MS = 300_000;
const OIDC_FETCH_TIMEOUT_MS = 10_000;
const OIDC_TX_TTL_SECONDS = 300;
const MAX_CONSUMED_TX_IDS = 4096;
const MAX_REVOKED_SIDS = 4096;
const BREAK_GLASS_WINDOW_MS = 60_000;
const BREAK_GLASS_MAX_PER_EMAIL = 5;
const BREAK_GLASS_MAX_PER_SOURCE = 20;
const BREAK_GLASS_MAX_BUCKETS = 4096;
const BREAK_GLASS_MAX_BODY_BYTES = 16_384;
const BREAK_GLASS_AUDIT_MAX_PER_REASON = 8;
const OIDC_TX_COOKIE_NAME = "prood_oidc_tx";
const ENT_SESSION_COOKIE_NAME = "prood_ent_session";

const ALLOWED_JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "EdDSA",
] as const;

export interface OidcDiscoveryMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  scopes_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  response_types_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  [key: string]: unknown;
}

export type BreakGlassCredentialVerifier = (
  email: string,
  password: string,
) => Promise<
  | { ok: true; authSubject: string; displayName?: string }
  | { ok: false }
>;

export interface EnterpriseOidcAdapterOptions {
  config: EnterpriseOidcConfig;
  secret: string;
  baseURL: string;
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock?: { now(): Date };
  fetchImpl?: typeof fetch;
  onAuthFailure?: (info: {
    path: string;
    reasonCode: string;
    detail?: string;
  }) => Promise<void>;
  onBreakGlassEvent?: (info: {
    outcome: "allowed" | "denied";
    path: string;
    reasonCode: string;
    userId?: UserId | null;
    detail?: string;
  }) => Promise<void>;
  breakGlassCredentialVerifier?: BreakGlassCredentialVerifier;
  breakGlassRevoker?: {
    revokeUserSessions?(target: AuthUserTarget): Promise<void>;
  };
}

export type EnterpriseOidcCombinedAdapter = AuthPort & McpTokenVerifier;

function parseScopes(rawScope: unknown, rawScp?: unknown): string[] {
  const scopes = new Set<string>();
  const addFrom = (val: unknown) => {
    if (typeof val === "string") {
      for (const item of val.split(/[\s,]+/)) {
        const trimmed = item.trim();
        if (trimmed) scopes.add(trimmed);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          scopes.add(item.trim());
        }
      }
    }
  };
  addFrom(rawScope);
  addFrom(rawScp);
  return Array.from(scopes);
}

function isJoseVerificationError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return (
    typeof code === "string" &&
    (code.startsWith("ERR_JW") ||
      code.startsWith("ERR_JWS") ||
      code.startsWith("ERR_JWE"))
  );
}

function parseCookieHeader(
  header: string | null | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      map.set(name, decodeURIComponent(rawVal));
    } catch {
      map.set(name, rawVal);
    }
  }
  return map;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomTokenUrlSafe(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function computePkceS256Challenge(verifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(verifier);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  return toBase64Url(new Uint8Array(digest));
}

async function deriveHmacKey(secret: string, purpose: string): Promise<Uint8Array> {
  const input = new TextEncoder().encode(`${secret}::${purpose}`);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(digest);
}

function sanitizeReturnTo(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "/";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return "/";
  }
  try {
    const parsed = new URL(trimmed, "https://prood.local");
    if (
      parsed.origin !== "https://prood.local" ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//")
    ) {
      return "/";
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function parseValidOidcSubject(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (
    raw.length === 0 ||
    raw.length > 255 ||
    raw.trim().length === 0 ||
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    return null;
  }
  return raw;
}

function jsonError(
  status: number,
  code: ApiErrorCode,
  messageKey: string,
): Response {
  return new Response(
    JSON.stringify({
      contractVersion: CONTRACT_VERSION,
      error: { code, messageKey },
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
}

function formatCookie(input: {
  name: string;
  value: string;
  path: string;
  maxAgeSeconds: number;
  secure: boolean;
}): string {
  const parts = [
    `${input.name}=${encodeURIComponent(input.value)}`,
    `Path=${input.path}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.trunc(input.maxAgeSeconds))}`,
  ];
  if (input.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function trackBoundedSet(set: Set<string>, value: string, maxSize: number): void {
  if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

function encodeBasicAuthHeader(clientId: string, clientSecret: string): string {
  const credentials = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  const bytes = new TextEncoder().encode(credentials);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `Basic ${btoa(binary)}`;
}

function resolveTokenAuthMethod(
  config: EnterpriseOidcConfig,
  discovery: OidcDiscoveryMetadata,
): OidcTokenEndpointAuthMethod {
  if (config.tokenEndpointAuthMethod) {
    return config.tokenEndpointAuthMethod;
  }
  if (!config.clientSecret) {
    return "none";
  }
  const supported = Array.isArray(discovery.token_endpoint_auth_methods_supported)
    ? discovery.token_endpoint_auth_methods_supported.filter(
        (m): m is string => typeof m === "string",
      )
    : [];
  if (supported.length > 0) {
    if (
      supported.includes("client_secret_basic") &&
      !supported.includes("client_secret_post")
    ) {
      return "client_secret_basic";
    }
    if (supported.includes("client_secret_post")) {
      return "client_secret_post";
    }
    if (supported.includes("client_secret_basic")) {
      return "client_secret_basic";
    }
  }
  return "client_secret_post";
}

function consumeRateBudget(
  buckets: Map<string, { count: number; resetAtMs: number }>,
  key: string,
  limit: number,
  windowMs: number,
  nowMs: number,
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const existing = buckets.get(key);
  if (!existing || nowMs >= existing.resetAtMs) {
    if (existing) {
      buckets.delete(key);
    }
    if (buckets.size >= BREAK_GLASS_MAX_BUCKETS) {
      for (const [entryKey, entryVal] of buckets) {
        if (nowMs >= entryVal.resetAtMs) {
          buckets.delete(entryKey);
        }
      }
      if (buckets.size >= BREAK_GLASS_MAX_BUCKETS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }
    }
    buckets.set(key, { count: 1, resetAtMs: nowMs + windowMs });
    return { allowed: true };
  }
  if (existing.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((existing.resetAtMs - nowMs) / 1000),
      ),
    };
  }
  existing.count += 1;
  return { allowed: true };
}

function matchesAcrAmr(
  payload: Record<string, unknown>,
  requiredAcr: readonly string[],
  requiredAmr: readonly string[],
): string | null {
  if (requiredAcr.length > 0) {
    const acr = typeof payload.acr === "string" ? payload.acr : "";
    if (!acr || !requiredAcr.includes(acr)) {
      return "Required authentication context (acr) not satisfied";
    }
  }
  if (requiredAmr.length > 0) {
    const amr = Array.isArray(payload.amr)
      ? payload.amr.filter((item): item is string => typeof item === "string")
      : [];
    const ok = requiredAmr.some((req) => amr.includes(req));
    if (!ok) {
      return "Required authentication method (amr) not satisfied";
    }
  }
  return null;
}

/**
 * Enterprise external IdP adapter: OIDC Authorization Code + PKCE Web login +
 * OAuth 2.1 JWKS Resource Server verification for `/mcp` + audited break-glass.
 */
export function createEnterpriseOidcAdapter(
  options: EnterpriseOidcAdapterOptions,
): EnterpriseOidcCombinedAdapter {
  const { config, secret, uow, idGenerator } = options;
  const normalizedBaseUrl = options.baseURL.replace(/\/+$/, "");
  const isHttpsCookie = normalizedBaseUrl.startsWith("https://");
  const callbackUrl = `${normalizedBaseUrl}/api/auth/enterprise/callback`;
  const clock = options.clock ?? { now: () => new Date() };
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const identityUseCases = createIdentityUseCases({
    uow,
    idGenerator,
    clock,
  });

  const consumedTxIds = new Set<string>();
  const revokedSessionIds = new Set<string>();
  const breakGlassSourceBuckets = new Map<
    string,
    { count: number; resetAtMs: number }
  >();
  const breakGlassEmailBuckets = new Map<
    string,
    { count: number; resetAtMs: number }
  >();
  const breakGlassDeniedAuditBuckets = new Map<
    string,
    { count: number; resetAtMs: number }
  >();
  const allowInsecureHttp =
    config.allowInsecureHttp ?? isLoopbackExternalUrl(config.issuer);
  const normalizedAllowlist = new Set(
    config.breakGlass.allowlistedEmails.map((entry) => normalizeEmail(entry)),
  );

  async function fetchWithGuard(
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const validatedUrl = assertValidExternalUrl(
      url,
      "oidcEndpoint",
      allowInsecureHttp,
      { preserveExact: true },
    );
    return fetchFn(validatedUrl, {
      ...init,
      redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
    });
  }

  async function readBoundedBreakGlassBody(
    request: Request,
  ): Promise<
    | { ok: true; value: Record<string, unknown> | null }
    | { ok: false; status: 413 }
  > {
    const declaredLen = request.headers.get("content-length");
    if (declaredLen !== null && declaredLen.trim() !== "") {
      const parsedLen = Number(declaredLen);
      if (Number.isFinite(parsedLen) && parsedLen > BREAK_GLASS_MAX_BODY_BYTES) {
        return { ok: false, status: 413 };
      }
    }
    if (!request.body) {
      return { ok: true, value: null };
    }
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > BREAK_GLASS_MAX_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      const parsed = JSON.parse(new TextDecoder().decode(merged)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, value: parsed as Record<string, unknown> };
      }
      return { ok: true, value: null };
    } catch {
      return { ok: true, value: null };
    }
  }

  let cachedDiscovery: { data: OidcDiscoveryMetadata; fetchedAtMs: number } | null =
    null;
  let cachedJwks: {
    verifySet: ReturnType<typeof createLocalJWKSet>;
    fetchedAtMs: number;
  } | null = null;
  let inFlightJwksRefresh: Promise<ReturnType<typeof createLocalJWKSet>> | null =
    null;
  let lastForcedJwksRefreshMs = Number.NEGATIVE_INFINITY;

  const txKeyPromise = deriveHmacKey(secret, "prood-oidc-tx");
  const sessionKeyPromise = deriveHmacKey(secret, "prood-ent-session");

  async function recordFailure(
    path: string,
    reasonCode: string,
    detail?: string,
  ): Promise<void> {
    if (!options.onAuthFailure) return;
    await options.onAuthFailure({ path, reasonCode, detail }).catch(() => undefined);
  }

  async function recordBreakGlass(input: {
    outcome: "allowed" | "denied";
    path: string;
    reasonCode: string;
    userId?: UserId | null;
    detail?: string;
    sourceKey?: string;
  }): Promise<void> {
    if (!options.onBreakGlassEvent) return;
    if (input.outcome === "denied") {
      const throttleKey = `${input.sourceKey ?? "global"}:${input.reasonCode}`;
      const bucket = consumeRateBudget(
        breakGlassDeniedAuditBuckets,
        throttleKey,
        BREAK_GLASS_AUDIT_MAX_PER_REASON,
        BREAK_GLASS_WINDOW_MS,
        clock.now().getTime(),
      );
      if (!bucket.allowed) {
        return;
      }
    }
    await options
      .onBreakGlassEvent({
        outcome: input.outcome,
        path: input.path,
        reasonCode: input.reasonCode,
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
      })
      .catch(() => undefined);
  }

  async function getDiscoveryMetadata(
    forceRefresh = false,
  ): Promise<OidcDiscoveryMetadata> {
    if (
      config.authorizationEndpoint &&
      config.tokenEndpoint &&
      config.jwksUri
    ) {
      return {
        issuer: config.issuer,
        authorization_endpoint: config.authorizationEndpoint,
        token_endpoint: config.tokenEndpoint,
        jwks_uri: config.jwksUri,
        ...(config.userinfoEndpoint
          ? { userinfo_endpoint: config.userinfoEndpoint }
          : {}),
        scopes_supported: [...config.scopes],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
      };
    }

    const nowMs = clock.now().getTime();
    if (
      !forceRefresh &&
      cachedDiscovery &&
      nowMs - cachedDiscovery.fetchedAtMs < DISCOVERY_CACHE_TTL_MS
    ) {
      return cachedDiscovery.data;
    }

    const res = await fetchWithGuard(config.discoveryUrl, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(
        `OIDC discovery fetch failed with status ${res.status}`,
      );
    }
    const raw = (await res.json()) as Partial<OidcDiscoveryMetadata>;
    const issuer = raw.issuer;
    if (!issuer || issuer !== config.issuer) {
      throw new Error(
        `OIDC discovery issuer mismatch: expected "${config.issuer}", received "${raw.issuer}"`,
      );
    }
    const authEpRaw =
      config.authorizationEndpoint ??
      (typeof raw.authorization_endpoint === "string"
        ? raw.authorization_endpoint
        : "");
    const tokenEpRaw =
      config.tokenEndpoint ??
      (typeof raw.token_endpoint === "string" ? raw.token_endpoint : "");
    const jwksUriRaw =
      config.jwksUri ??
      (typeof raw.jwks_uri === "string" ? raw.jwks_uri : "");
    const userinfoEpRaw =
      config.userinfoEndpoint ??
      (typeof raw.userinfo_endpoint === "string" ? raw.userinfo_endpoint : "");
    if (!authEpRaw || !tokenEpRaw || !jwksUriRaw) {
      throw new Error("OIDC discovery missing required endpoints or jwks_uri");
    }
    const merged: OidcDiscoveryMetadata = {
      ...raw,
      issuer,
      authorization_endpoint: assertValidExternalUrl(
        authEpRaw,
        "authorization_endpoint",
        allowInsecureHttp,
        { preserveExact: true },
      ),
      token_endpoint: assertValidExternalUrl(
        tokenEpRaw,
        "token_endpoint",
        allowInsecureHttp,
        { preserveExact: true },
      ),
      jwks_uri: assertValidExternalUrl(
        jwksUriRaw,
        "jwks_uri",
        allowInsecureHttp,
        { preserveExact: true },
      ),
      ...(userinfoEpRaw
        ? {
            userinfo_endpoint: assertValidExternalUrl(
              userinfoEpRaw,
              "userinfo_endpoint",
              allowInsecureHttp,
              { preserveExact: true },
            ),
          }
        : {}),
    };
    // Discovery may supply paths, but a separate service origin needs
    // an explicit operator override for that endpoint.
    const issuerOrigin = new URL(config.issuer).origin;
    for (const [endpoint, configured] of [
      [merged.token_endpoint, config.tokenEndpoint],
      [merged.jwks_uri, config.jwksUri],
      [merged.userinfo_endpoint, config.userinfoEndpoint],
    ] as const) {
      if (endpoint && !configured && new URL(endpoint).origin !== issuerOrigin) {
        throw new Error("OIDC discovery requires explicit configuration for cross-origin service endpoints");
      }
    }
    cachedDiscovery = { data: merged, fetchedAtMs: nowMs };
    return merged;
  }

  async function getExternalJwks(
    forceRefresh = false,
  ): Promise<ReturnType<typeof createLocalJWKSet>> {
    const nowMs = clock.now().getTime();
    if (
      !forceRefresh &&
      cachedJwks &&
      nowMs - cachedJwks.fetchedAtMs < JWKS_CACHE_TTL_MS
    ) {
      return cachedJwks.verifySet;
    }
    if (inFlightJwksRefresh) {
      return inFlightJwksRefresh;
    }
    if (
      forceRefresh &&
      cachedJwks &&
      nowMs - lastForcedJwksRefreshMs < JWKS_FORCED_REFRESH_COOLDOWN_MS
    ) {
      return cachedJwks.verifySet;
    }
    if (forceRefresh) {
      lastForcedJwksRefreshMs = nowMs;
    }

    const refreshPromise = (async () => {
      const meta = await getDiscoveryMetadata(forceRefresh);
      const jwksRes = await fetchWithGuard(meta.jwks_uri, {
        headers: { accept: "application/json" },
      });
      if (!jwksRes.ok) {
        throw new Error(`OIDC JWKS fetch failed with status ${jwksRes.status}`);
      }
      const jwks = (await jwksRes.json()) as JSONWebKeySet;
      if (!jwks || !Array.isArray(jwks.keys)) {
        throw new Error("Invalid OIDC JWKS payload");
      }
      const verifySet = createLocalJWKSet(jwks);
      cachedJwks = { verifySet, fetchedAtMs: clock.now().getTime() };
      return verifySet;
    })().finally(() => {
      if (inFlightJwksRefresh === refreshPromise) {
        inFlightJwksRefresh = null;
      }
    });

    inFlightJwksRefresh = refreshPromise;
    return refreshPromise;
  }

  async function verifyExternalJwt(
    jwt: string,
    verifyOpts: {
      audience: string | string[];
    },
  ): Promise<Record<string, unknown>> {
    let jwks = await getExternalJwks(false);
    const jwtOpts = {
      issuer: config.issuer,
      audience: verifyOpts.audience,
      algorithms: [...ALLOWED_JWT_ALGORITHMS],
      clockTolerance: config.clockToleranceSeconds,
      currentDate: clock.now(),
      requiredClaims: ["exp", "sub"],
    };
    try {
      const { payload } = await jwtVerify(jwt, jwks, jwtOpts);
      return payload as Record<string, unknown>;
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ERR_JWKS_NO_MATCHING_KEY") {
        jwks = await getExternalJwks(true);
        const { payload } = await jwtVerify(jwt, jwks, jwtOpts);
        return payload as Record<string, unknown>;
      }
      throw error;
    }
  }

  async function issueSessionCookie(input: {
    sessionId: string;
    authProvider: string;
    authSubject: string;
    email: string;
    emailVerified: boolean;
    name: string;
    isBreakGlass?: boolean;
    minIssuedAtMs?: number;
    ttlSeconds: number;
  }): Promise<{ cookie: string; expiresAtIso: string }> {
    const nowMs = Math.max(clock.now().getTime(), input.minIssuedAtMs ?? 0);
    const nowSec = Math.floor(nowMs / 1000);
    const expSec = nowSec + input.ttlSeconds;
    const key = await sessionKeyPromise;
    const token = await new SignJWT({
      sid: input.sessionId,
      provider: input.authProvider,
      email: input.email,
      emailVerified: input.emailVerified,
      name: input.name,
      iatMs: nowMs,
      ...(input.isBreakGlass ? { bg: true } : {}),
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(input.authSubject)
      .setIssuedAt(nowSec)
      .setExpirationTime(expSec)
      .sign(key);

    return {
      cookie: formatCookie({
        name: ENT_SESSION_COOKIE_NAME,
        value: token,
        path: "/",
        maxAgeSeconds: input.ttlSeconds,
        secure: isHttpsCookie,
      }),
      expiresAtIso: new Date(expSec * 1000).toISOString(),
    };
  }

  function clearTxCookie(): string {
    return formatCookie({
      name: OIDC_TX_COOKIE_NAME,
      value: "",
      path: "/api/auth",
      maxAgeSeconds: 0,
      secure: isHttpsCookie,
    });
  }

  function clearSessionCookie(): string {
    return formatCookie({
      name: ENT_SESSION_COOKIE_NAME,
      value: "",
      path: "/",
      maxAgeSeconds: 0,
      secure: isHttpsCookie,
    });
  }

  async function handleOidcLogin(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const returnTo = sanitizeReturnTo(
      url.searchParams.get("return_to") ??
        url.searchParams.get("returnTo") ??
        url.searchParams.get("redirect"),
    );
    let discovery: OidcDiscoveryMetadata;
    try {
      discovery = await getDiscoveryMetadata();
    } catch {
      await recordFailure(path, "OIDC_DISCOVERY_ERROR");
      return jsonError(502, "INTERNAL_ERROR", "error.generic");
    }

    const txId = randomTokenUrlSafe(16);
    const state = randomTokenUrlSafe(24);
    const nonce = randomTokenUrlSafe(24);
    const codeVerifier = randomTokenUrlSafe(32);
    const codeChallenge = await computePkceS256Challenge(codeVerifier);
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    const txKey = await txKeyPromise;
    const txToken = await new SignJWT({
      txId,
      state,
      nonce,
      codeVerifier,
      returnTo,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + OIDC_TX_TTL_SECONDS)
      .sign(txKey);

    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", config.clientId);
    authUrl.searchParams.set("redirect_uri", callbackUrl);
    authUrl.searchParams.set("scope", config.scopes.join(" "));
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (config.requiredAcrValues.length > 0) {
      authUrl.searchParams.set(
        "acr_values",
        config.requiredAcrValues.join(" "),
      );
    }

    return new Response(null, {
      status: 302,
      headers: {
        location: authUrl.toString(),
        "cache-control": "no-store",
        "set-cookie": formatCookie({
          name: OIDC_TX_COOKIE_NAME,
          value: txToken,
          path: "/api/auth",
          maxAgeSeconds: OIDC_TX_TTL_SECONDS,
          secure: isHttpsCookie,
        }),
      },
    });
  }

  async function handleOidcCallback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const clearedTx = clearTxCookie();
    const failWithTxClear = (
      status: number,
      code: ApiErrorCode,
      messageKey: string,
    ): Response =>
      new Response(
        JSON.stringify({
          contractVersion: CONTRACT_VERSION,
          error: { code, messageKey },
        }),
        {
          status,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            "set-cookie": clearedTx,
          },
        },
      );

    const idpError = url.searchParams.get("error");
    if (idpError) {
      await recordFailure(path, "OIDC_PROVIDER_ERROR", idpError);
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }

    const code = url.searchParams.get("code")?.trim();
    const state = url.searchParams.get("state")?.trim();
    if (!code || !state) {
      await recordFailure(path, "OIDC_MISSING_CALLBACK_PARAMS");
      return failWithTxClear(400, "VALIDATION_ERROR", "error.validation");
    }

    const cookies = parseCookieHeader(request.headers.get("cookie"));
    const rawTxToken = cookies.get(OIDC_TX_COOKIE_NAME);
    if (!rawTxToken) {
      await recordFailure(path, "OIDC_INVALID_STATE");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }

    let txPayload: Record<string, unknown>;
    try {
      const txKey = await txKeyPromise;
      const verified = await jwtVerify(rawTxToken, txKey, {
        algorithms: ["HS256"],
        currentDate: clock.now(),
      });
      txPayload = verified.payload as Record<string, unknown>;
    } catch {
      await recordFailure(path, "OIDC_INVALID_STATE");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }

    const txId = typeof txPayload.txId === "string" ? txPayload.txId : "";
    const expectedState =
      typeof txPayload.state === "string" ? txPayload.state : "";
    const expectedNonce =
      typeof txPayload.nonce === "string" ? txPayload.nonce : "";
    const codeVerifier =
      typeof txPayload.codeVerifier === "string" ? txPayload.codeVerifier : "";
    const returnTo = sanitizeReturnTo(
      typeof txPayload.returnTo === "string" ? txPayload.returnTo : "/",
    );

    if (
      !txId ||
      consumedTxIds.has(txId) ||
      !expectedState ||
      state !== expectedState ||
      !expectedNonce ||
      !codeVerifier
    ) {
      await recordFailure(path, "OIDC_INVALID_STATE");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }
    trackBoundedSet(consumedTxIds, txId, MAX_CONSUMED_TX_IDS);

    let discovery: OidcDiscoveryMetadata;
    try {
      discovery = await getDiscoveryMetadata();
    } catch {
      await recordFailure(path, "OIDC_DISCOVERY_ERROR");
      return failWithTxClear(502, "INTERNAL_ERROR", "error.generic");
    }

    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: callbackUrl,
      code_verifier: codeVerifier,
    });
    const tokenHeaders: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    const tokenAuthMethod = resolveTokenAuthMethod(config, discovery);
    if (tokenAuthMethod === "client_secret_basic" && config.clientSecret) {
      tokenHeaders.authorization = encodeBasicAuthHeader(
        config.clientId,
        config.clientSecret,
      );
    } else {
      tokenBody.set("client_id", config.clientId);
      if (tokenAuthMethod === "client_secret_post" && config.clientSecret) {
        tokenBody.set("client_secret", config.clientSecret);
      }
    }

    let tokenJson: Record<string, unknown>;
    try {
      const tokenRes = await fetchWithGuard(discovery.token_endpoint, {
        method: "POST",
        headers: tokenHeaders,
        body: tokenBody,
      });
      if (!tokenRes.ok) {
        await recordFailure(path, "OIDC_TOKEN_EXCHANGE_FAILED");
        return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
      }
      tokenJson = (await tokenRes.json()) as Record<string, unknown>;
    } catch {
      await recordFailure(path, "OIDC_TOKEN_EXCHANGE_FAILED");
      return failWithTxClear(502, "INTERNAL_ERROR", "error.generic");
    }

    const rawIdToken =
      typeof tokenJson.id_token === "string" ? tokenJson.id_token : "";
    if (!rawIdToken) {
      await recordFailure(path, "OIDC_MISSING_ID_TOKEN");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }

    let idPayload: Record<string, unknown>;
    try {
      idPayload = await verifyExternalJwt(rawIdToken, {
        audience: config.clientId,
      });
    } catch {
      await recordFailure(path, "OIDC_INVALID_ID_TOKEN");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }

    if (idPayload.nonce !== expectedNonce) {
      await recordFailure(path, "OIDC_NONCE_MISMATCH");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }
    const hasMultipleAudiences =
      Array.isArray(idPayload.aud) && idPayload.aud.length > 1;
    if (
      (idPayload.azp !== undefined && idPayload.azp !== config.clientId) ||
      (hasMultipleAudiences && idPayload.azp !== config.clientId)
    ) {
      await recordFailure(path, "OIDC_AZP_MISMATCH");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }
    const mfaError = matchesAcrAmr(
      idPayload,
      config.requiredAcrValues,
      config.requiredAmrValues,
    );
    if (mfaError) {
      await recordFailure(path, "OIDC_MFA_POLICY_NOT_SATISFIED");
      return failWithTxClear(403, "FORBIDDEN", "error.forbidden");
    }

    const sub = parseValidOidcSubject(idPayload.sub);
    if (!sub) {
      await recordFailure(path, "OIDC_MISSING_SUBJECT");
      return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
    }

    const idEmail =
      typeof idPayload.email === "string" && idPayload.email.trim()
        ? normalizeEmail(idPayload.email.trim())
        : "";
    const idEmailVerified =
      typeof idPayload.email_verified === "boolean"
        ? idPayload.email_verified
        : undefined;
    let email = idEmail;
    let emailVerified = idEmailVerified === true;
    let displayName =
      typeof idPayload.name === "string" ? idPayload.name.trim() : "";

    const rawAccessToken =
      typeof tokenJson.access_token === "string" ? tokenJson.access_token : "";
    if ((!email || idEmailVerified === undefined) && discovery.userinfo_endpoint && rawAccessToken) {
      try {
        const uiRes = await fetchWithGuard(discovery.userinfo_endpoint, {
          headers: {
            authorization: `Bearer ${rawAccessToken}`,
            accept: "application/json",
          },
        });
        if (uiRes.ok) {
          const ui = (await uiRes.json()) as Record<string, unknown>;
          if (typeof ui.sub !== "string" || ui.sub !== sub) {
            await recordFailure(path, "OIDC_USERINFO_SUBJECT_MISMATCH");
            return failWithTxClear(401, "UNAUTHORIZED", "error.unauthorized");
          }
          const uiEmail =
            typeof ui.email === "string" && ui.email.trim()
              ? normalizeEmail(ui.email.trim())
              : "";
          const uiEmailVerified =
            typeof ui.email_verified === "boolean"
              ? ui.email_verified
              : undefined;
          if (!email && uiEmail) {
            email = uiEmail;
            emailVerified = uiEmailVerified === true;
          } else if (email && uiEmail && uiEmail !== email) {
            await recordFailure(path, "OIDC_USERINFO_EMAIL_MISMATCH");
            return failWithTxClear(
              403,
              "FORBIDDEN",
              "error.emailVerificationRequired",
            );
          } else if (email && uiEmail === email && uiEmailVerified === true) {
            emailVerified = true;
          }
          if (!displayName && typeof ui.name === "string") {
            displayName = ui.name.trim();
          }
        }
      } catch {
        // fail closed below if verified email is missing
      }
    }

    const normalizedEmail = email;
    if (!normalizedEmail || emailVerified !== true) {
      await recordFailure(path, "EMAIL_VERIFICATION_REQUIRED");
      return failWithTxClear(403, "FORBIDDEN", "error.emailVerificationRequired");
    }

    const sessionId = `ent_${randomTokenUrlSafe(18)}`;
    let resolvedUser;
    try {
      resolvedUser = await identityUseCases.resolveProodUser({
        sessionId,
        authProvider: config.providerId,
        authSubject: sub,
        email: normalizedEmail,
        emailVerified: true,
        name: displayName || normalizedEmail,
        expiresAt: new Date(
          clock.now().getTime() + config.sessionTtlSeconds * 1000,
        ).toISOString(),
      });
    } catch (error) {
      if (isUserDisabledError(error)) {
        await recordFailure(path, "USER_DISABLED");
        return failWithTxClear(403, "FORBIDDEN", "error.userDisabled");
      }
      if (isEmailVerificationRequiredError(error)) {
        await recordFailure(path, "EMAIL_VERIFICATION_REQUIRED");
        return failWithTxClear(
          403,
          "FORBIDDEN",
          "error.emailVerificationRequired",
        );
      }
      if (isIdentityConflictError(error)) {
        await recordFailure(path, "IDENTITY_CONFLICT");
        return failWithTxClear(403, "FORBIDDEN", "error.identityConflict");
      }
      throw error;
    }

    const prevValidAfterMs = resolvedUser.tokensValidAfter
      ? Date.parse(resolvedUser.tokensValidAfter)
      : NaN;
    const { cookie } = await issueSessionCookie({
      sessionId,
      authProvider: config.providerId,
      authSubject: sub,
      email: normalizedEmail,
      emailVerified: true,
      name: displayName || normalizedEmail,
      ...(Number.isFinite(prevValidAfterMs)
        ? { minIssuedAtMs: prevValidAfterMs + 1 }
        : {}),
      ttlSeconds: config.sessionTtlSeconds,
    });

    const headers = new Headers({
      location: returnTo,
      "cache-control": "no-store",
    });
    headers.append("set-cookie", clearedTx);
    headers.append("set-cookie", cookie);
    return new Response(null, { status: 302, headers });
  }

  async function handleBreakGlass(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (!config.breakGlass.enabled) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_DISABLED",
      });
      return jsonError(403, "FORBIDDEN", "error.breakGlassDisabled");
    }
    if (!options.breakGlassCredentialVerifier) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_VERIFIER_UNAVAILABLE",
      });
      return jsonError(403, "FORBIDDEN", "error.breakGlassDisabled");
    }

    const nowMs = clock.now().getTime();
    // Unauthenticated client headers (X-Forwarded-For / X-Real-IP) must never
    // partition or bypass break-glass rate limits without a trusted proxy layer.
    const sourceKey = "global";
    const sourceBudget = consumeRateBudget(
      breakGlassSourceBuckets,
      sourceKey,
      BREAK_GLASS_MAX_PER_SOURCE,
      BREAK_GLASS_WINDOW_MS,
      nowMs,
    );
    if (!sourceBudget.allowed) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_RATE_LIMITED",
        sourceKey,
      });
      return new Response(
        JSON.stringify({
          contractVersion: CONTRACT_VERSION,
          error: { code: "RATE_LIMITED", messageKey: "error.rateLimited" },
        }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            "retry-after": String(sourceBudget.retryAfterSeconds),
          },
        },
      );
    }

    const bodyResult = await readBoundedBreakGlassBody(request);
    if (!bodyResult.ok) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_PAYLOAD_TOO_LARGE",
        sourceKey,
      });
      return jsonError(413, "PAYLOAD_TOO_LARGE", "error.payloadTooLarge");
    }
    const body = bodyResult.value;
    const email =
      typeof body?.email === "string" ? normalizeEmail(body.email) : "";
    const password = typeof body?.password === "string" ? body.password : "";
    if (!email || !password) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_VALIDATION_ERROR",
        sourceKey,
      });
      return jsonError(400, "VALIDATION_ERROR", "error.validation");
    }

    if (!normalizedAllowlist.has(email)) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_NOT_ALLOWLISTED",
        sourceKey,
      });
      return jsonError(403, "FORBIDDEN", "error.forbidden");
    }

    const emailBudget = consumeRateBudget(
      breakGlassEmailBuckets,
      email,
      BREAK_GLASS_MAX_PER_EMAIL,
      BREAK_GLASS_WINDOW_MS,
      nowMs,
    );
    if (!emailBudget.allowed) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_RATE_LIMITED",
        sourceKey,
      });
      return new Response(
        JSON.stringify({
          contractVersion: CONTRACT_VERSION,
          error: { code: "RATE_LIMITED", messageKey: "error.rateLimited" },
        }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            "retry-after": String(emailBudget.retryAfterSeconds),
          },
        },
      );
    }

    const dbUser = await uow.run((repos) => repos.users.findByEmail(email));
    if (!dbUser) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_USER_NOT_FOUND",
      });
      return jsonError(401, "UNAUTHORIZED", "error.unauthorized");
    }
    if (dbUser.disabledAt != null) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_USER_DISABLED",
        userId: dbUser.id,
      });
      return jsonError(403, "FORBIDDEN", "error.userDisabled");
    }
    if (!dbUser.isInstanceAdmin) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_REQUIRES_INSTANCE_ADMIN",
        userId: dbUser.id,
      });
      return jsonError(403, "FORBIDDEN", "error.forbidden");
    }

    const credResult = await options.breakGlassCredentialVerifier(
      email,
      password,
    );
    if (!credResult.ok) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_INVALID_CREDENTIALS",
        userId: dbUser.id,
      });
      return jsonError(401, "UNAUTHORIZED", "error.unauthorized");
    }

    const boundUser = await uow.run((repos) =>
      repos.users.findByAuthIdentity("better-auth", credResult.authSubject),
    );
    if (!boundUser || boundUser.id !== dbUser.id) {
      await recordBreakGlass({
        outcome: "denied",
        path,
        reasonCode: "BREAK_GLASS_IDENTITY_MISMATCH",
        userId: dbUser.id,
      });
      return jsonError(403, "FORBIDDEN", "error.identityConflict");
    }

    await recordBreakGlass({
      outcome: "allowed",
      path,
      reasonCode: "BREAK_GLASS_AUTHENTICATED",
      userId: dbUser.id,
    });

    const prevBgValidAfterMs = dbUser.tokensValidAfter
      ? Date.parse(dbUser.tokensValidAfter)
      : NaN;
    const sessionId = `bg_${randomTokenUrlSafe(18)}`;
    const { cookie, expiresAtIso } = await issueSessionCookie({
      sessionId,
      authProvider: "better-auth",
      authSubject: credResult.authSubject,
      email: dbUser.email,
      emailVerified: true,
      name: credResult.displayName ?? dbUser.displayName,
      isBreakGlass: true,
      ...(Number.isFinite(prevBgValidAfterMs)
        ? { minIssuedAtMs: prevBgValidAfterMs + 1 }
        : {}),
      ttlSeconds: config.breakGlass.sessionTtlSeconds,
    });

    return new Response(
      JSON.stringify({
        contractVersion: CONTRACT_VERSION,
        user: {
          id: dbUser.id,
          email: dbUser.email,
          displayName: dbUser.displayName,
          isInstanceAdmin: true,
        },
        breakGlass: true,
        expiresAt: expiresAtIso,
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "set-cookie": cookie,
        },
      },
    );
  }

  async function resolveVerifiedSession(headers: Headers): Promise<{
    session: AuthSessionInfo;
    iatMs: number;
    user: UserRecord;
  } | null> {
    const cookies = parseCookieHeader(headers.get("cookie"));
    const rawSession = cookies.get(ENT_SESSION_COOKIE_NAME);
    if (!rawSession) return null;

    let payload: Record<string, unknown>;
    try {
      const key = await sessionKeyPromise;
      const verified = await jwtVerify(rawSession, key, {
        algorithms: ["HS256"],
        currentDate: clock.now(),
        requiredClaims: ["sub", "exp"],
      });
      payload = verified.payload as Record<string, unknown>;
    } catch {
      return null;
    }

    const sid = typeof payload.sid === "string" ? payload.sid : "";
    const authProvider =
      typeof payload.provider === "string" ? payload.provider : "";
    const authSubject = typeof payload.sub === "string" ? payload.sub : "";
    const email = typeof payload.email === "string" ? payload.email : "";
    const name = typeof payload.name === "string" ? payload.name : email;
    const exp = typeof payload.exp === "number" ? payload.exp : 0;
    const iatMs = typeof payload.iatMs === "number" ? payload.iatMs : 0;
    const isBreakGlass = payload.bg === true;

    if (
      !sid ||
      revokedSessionIds.has(sid) ||
      !authProvider ||
      !authSubject ||
      !email
    ) {
      return null;
    }

    const user = await uow.run((repos) =>
      repos.users.findByAuthIdentity(authProvider, authSubject),
    );
    if (!user) {
      return null;
    }
    if (user.disabledAt != null) {
      return null;
    }
    if (isBreakGlass || authProvider === "better-auth") {
      if (
        !config.breakGlass.enabled ||
        !user.isInstanceAdmin ||
        !normalizedAllowlist.has(normalizeEmail(user.email))
      ) {
        return null;
      }
    }
    if (user.tokensValidAfter != null) {
      const validAfterMs = Date.parse(user.tokensValidAfter);
      if (!Number.isFinite(validAfterMs) || iatMs <= validAfterMs) {
        return null;
      }
    }

    return {
      session: {
        sessionId: sid,
        authProvider,
        authSubject,
        email: user.email,
        emailVerified: payload.emailVerified === true,
        name: user.displayName || name,
        expiresAt: new Date(exp * 1000).toISOString(),
        ...(isBreakGlass ? { isBreakGlass: true } : {}),
      },
      iatMs,
      user,
    };
  }

  return {
    async handler(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const path = url.pathname;

      if (
        method === "GET" &&
        (path === "/api/auth/enterprise/login" || path === "/api/auth/oidc/login")
      ) {
        return handleOidcLogin(request);
      }
      if (
        method === "GET" &&
        (path === "/api/auth/enterprise/callback" ||
          path === "/api/auth/oidc/callback")
      ) {
        return handleOidcCallback(request);
      }
      if (method === "POST" && path === "/api/auth/enterprise/break-glass") {
        return handleBreakGlass(request);
      }
      if (method === "POST" && path === "/api/auth/sign-out") {
        const resolved = await resolveVerifiedSession(request.headers);
        if (resolved) {
          trackBoundedSet(
            revokedSessionIds,
            resolved.session.sessionId,
            MAX_REVOKED_SIDS,
          );
          const candidateMs = Math.max(
            clock.now().getTime(),
            Number.isFinite(resolved.iatMs) ? resolved.iatMs : 0,
          );
          const candidateIso = new Date(candidateMs).toISOString();
          await uow.run(async (repos) => {
            if (repos.users.advanceTokensValidAfter) {
              await repos.users.advanceTokensValidAfter(
                resolved.user.id,
                candidateIso,
                candidateIso,
              );
              return;
            }
            const latestUser = await repos.users.findById(resolved.user.id);
            const existingMs = latestUser?.tokensValidAfter
              ? Date.parse(latestUser.tokensValidAfter)
              : 0;
            const revokeMs = Math.max(
              candidateMs,
              Number.isFinite(existingMs) ? existingMs : 0,
            );
            const revokeIso = new Date(revokeMs).toISOString();
            await repos.users.setTokensValidAfter(resolved.user.id, revokeIso, revokeIso);
          });
        }
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            "set-cookie": clearSessionCookie(),
          },
        });
      }
      if (method === "GET" && path === "/api/auth/get-session") {
        const current = await this.getSession(request.headers);
        return new Response(JSON.stringify(current ? { session: current } : null), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        });
      }
      return jsonError(404, "NOT_FOUND", "error.notFound");
    },

    async getSession(headers: Headers): Promise<AuthSessionInfo | null> {
      const resolved = await resolveVerifiedSession(headers);
      return resolved?.session ?? null;
    },

    async revokeUserSessions(target: AuthUserTarget): Promise<void> {
      await uow.run(async (repos) => {
        const latestUser = await repos.users.findById(target.userId);
        const existingMs = latestUser?.tokensValidAfter
          ? Date.parse(latestUser.tokensValidAfter)
          : 0;
        const revokeMs = Math.max(
          clock.now().getTime(),
          Number.isFinite(existingMs) ? existingMs + 1 : 0,
        );
        const revokeIso = new Date(revokeMs).toISOString();
        if (repos.users.advanceTokensValidAfter) {
          await repos.users.advanceTokensValidAfter(
            target.userId,
            revokeIso,
            revokeIso,
          );
          return;
        }
        await repos.users.setTokensValidAfter(
          target.userId,
          revokeIso,
          revokeIso,
        );
      });
      await options.breakGlassRevoker?.revokeUserSessions?.(target);
    },

    getProtectedResourceMetadata(): Record<string, unknown> {
      return {
        resource: config.mcpResource,
        authorization_servers: [config.issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: [
          ...(config.mcpScopes ?? [
            "openid",
            "profile",
            "email",
            MCP_READ_SCOPE,
            MCP_WRITE_SCOPE,
          ]),
        ],
      };
    },

    async getAuthorizationServerMetadata(): Promise<Record<string, unknown>> {
      return getDiscoveryMetadata();
    },

    async verifyBearerToken(
      headers: Headers,
      verifyOptions?: { requiredScopes?: string[] },
    ): Promise<McpTokenVerificationResult> {
      const authHeader = headers.get("authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Missing Bearer authorization token",
        };
      }
      const rawToken = authHeader.slice("Bearer ".length).trim();
      if (!rawToken) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Empty Bearer authorization token",
        };
      }

      let verifiedPayload: Record<string, unknown>;
      try {
        verifiedPayload = await verifyExternalJwt(rawToken, {
          audience: config.mcpAudiences,
        });
      } catch (error) {
        if (isJoseVerificationError(error)) {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description:
              error instanceof Error
                ? error.message
                : "Invalid or expired token",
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
          description:
            "Sender-constrained DPoP tokens cannot be used as Bearer tokens",
        };
      }

      if (
        verifiedPayload.resource !== undefined &&
        verifiedPayload.resource !== config.mcpResource
      ) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Access token resource mismatch",
        };
      }

      const mfaError = matchesAcrAmr(
        verifiedPayload,
        config.requiredAcrValues,
        config.requiredAmrValues,
      );
      if (mfaError) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: mfaError,
        };
      }

      const subject = parseValidOidcSubject(verifiedPayload.sub);
      if (!subject) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Access token missing or invalid sub claim",
        };
      }

      const tokenScopes = parseScopes(verifiedPayload.scope, verifiedPayload.scp);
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

      const rawEmail =
        typeof verifiedPayload.email === "string"
          ? verifiedPayload.email.trim()
          : "";
      const email = rawEmail ? normalizeEmail(rawEmail) : "";
      const emailVerified = verifiedPayload.email_verified === true;

      try {
        const accessCheck = await uow.run(async (repos) => {
          const boundUser = await repos.users.findByAuthIdentity(
            config.providerId,
            subject,
          );
          if (boundUser) {
            return {
              kind: "bound" as const,
              user: boundUser,
            };
          }
          if (!email || !emailVerified) {
            return {
              kind: "unverified" as const,
            };
          }
          const byEmail = await repos.users.findByEmail(email);
          if (!byEmail) {
            return {
              kind: "new" as const,
            };
          }
          const existingIdentities =
            typeof repos.users.listAuthIdentitiesForUser === "function"
              ? await repos.users.listAuthIdentitiesForUser(byEmail.id)
              : [];
          return {
            kind: "existing_email" as const,
            user: byEmail,
            existingIdentities,
          };
        });

        if (accessCheck.kind === "bound") {
          const user = accessCheck.user;
          if (user.disabledAt != null) {
            return {
              ok: false,
              status: 401,
              error: "invalid_token",
              description: "User account is disabled",
            };
          }
          if (user.tokensValidAfter != null) {
            const validAfterMs = Date.parse(user.tokensValidAfter);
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
        } else if (accessCheck.kind === "unverified") {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description: "Verified email claim required for unlinked external subject",
          };
        } else if (accessCheck.kind === "existing_email") {
          if (accessCheck.user.disabledAt != null) {
            return {
              ok: false,
              status: 401,
              error: "invalid_token",
              description: "User account is disabled",
            };
          }
          if (accessCheck.user.tokensValidAfter != null) {
            const validAfterMs = Date.parse(accessCheck.user.tokensValidAfter);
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
          const matchedThis = accessCheck.existingIdentities.some(
            (id) =>
              id.authProvider === config.providerId &&
              id.authSubject === subject,
          );
          if (accessCheck.existingIdentities.length > 0 && !matchedThis) {
            return {
              ok: false,
              status: 401,
              error: "invalid_token",
              description: "Account identity conflict for email claim",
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
          : config.mcpResource;

      return {
        ok: true,
        token: {
          authProvider: config.providerId,
          subject,
          clientId,
          scopes: tokenScopes,
          audience,
          expiresAt:
            typeof verifiedPayload.exp === "number" ? verifiedPayload.exp : 0,
          issuer:
            typeof verifiedPayload.iss === "string"
              ? verifiedPayload.iss
              : config.issuer,
          ...(email ? { email } : {}),
          emailVerified,
          ...(typeof verifiedPayload.name === "string"
            ? { name: verifiedPayload.name }
            : {}),
        },
      };
    },
  };
}
