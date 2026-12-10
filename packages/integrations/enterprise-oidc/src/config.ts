import type { AuthProfile } from "@prood/application";
import { MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@prood/contracts";
import { normalizeEmail } from "@prood/domain";

export interface EnterpriseBreakGlassConfig {
  enabled: boolean;
  allowlistedEmails: string[];
  sessionTtlSeconds: number;
}

export type OidcTokenEndpointAuthMethod =
  | "client_secret_post"
  | "client_secret_basic"
  | "none";

export interface EnterpriseOidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: OidcTokenEndpointAuthMethod;
  providerId: string;
  discoveryUrl: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  userinfoEndpoint?: string;
  scopes: string[];
  mcpScopes?: string[];
  mcpResource: string;
  mcpAudiences: string[];
  requiredAcrValues: string[];
  requiredAmrValues: string[];
  sessionTtlSeconds: number;
  clockToleranceSeconds: number;
  allowInsecureHttp?: boolean;
  breakGlass: EnterpriseBreakGlassConfig;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseBooleanFlag(
  raw: string | undefined,
  envName: string,
  defaultValue: boolean,
): boolean {
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new RangeError(
    `Invalid ${envName}: expected "true" or "false", received "${raw}"`,
  );
}

function parsePositiveIntOr(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  maxValue?: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new RangeError(
      `Invalid ${envName}: expected positive integer, received "${raw}"`,
    );
  }
  if (maxValue !== undefined && num > maxValue) {
    throw new RangeError(
      `Invalid ${envName}: must be <= ${maxValue}, received "${raw}"`,
    );
  }
  return num;
}

function parseNonNegativeIntOr(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  maxValue: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > maxValue) {
    throw new RangeError(
      `Invalid ${envName}: expected integer in 0..${maxValue}, received "${raw}"`,
    );
  }
  return num;
}

export function isLoopbackExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

export function assertValidExternalUrl(
  rawUrl: string,
  envName: string,
  allowInsecureHttp: boolean,
  options: { preserveExact?: boolean; rejectQueryOrHash?: boolean } = {},
): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL for ${envName}: "${rawUrl}"`);
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  const isAllowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && allowInsecureHttp && isLoopback);
  if (!isAllowedProtocol) {
    throw new Error(
      `${envName} must use https:// (got "${rawUrl}")`,
    );
  }
  if (options.rejectQueryOrHash && (parsed.search || parsed.hash)) {
    throw new Error(
      `${envName} must not contain query or fragment components (got "${rawUrl}")`,
    );
  }
  if (options.preserveExact) {
    return trimmed;
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Resolves `PROOD_AUTH_PROFILE` fail-closed. Defaults to `"standalone"`.
 */
export function resolveAuthProfileFromEnv(
  env: Record<string, string | undefined> = process.env,
): AuthProfile {
  const raw = env.PROOD_AUTH_PROFILE?.trim().toLowerCase();
  if (!raw || raw === "standalone") {
    return "standalone";
  }
  if (raw === "enterprise") {
    return "enterprise";
  }
  throw new RangeError(
    `Invalid PROOD_AUTH_PROFILE "${env.PROOD_AUTH_PROFILE}": expected "standalone" or "enterprise"`,
  );
}

/**
 * Parses and validates Enterprise OIDC & Resource Server configuration fail-closed.
 */
export function resolveEnterpriseOidcConfigFromEnv(
  env: Record<string, string | undefined>,
  server: { baseURL: string; mcpResource: string },
): EnterpriseOidcConfig {
  const isProduction = env.NODE_ENV === "production";
  const allowInsecureHttp =
    !isProduction ||
    parseBooleanFlag(
      env.PROOD_OIDC_ALLOW_INSECURE_HTTP,
      "PROOD_OIDC_ALLOW_INSECURE_HTTP",
      false,
    );

  const rawIssuer = env.PROOD_OIDC_ISSUER?.trim();
  if (!rawIssuer) {
    throw new Error(
      "PROOD_OIDC_ISSUER is required when PROOD_AUTH_PROFILE=enterprise",
    );
  }
  const issuer = assertValidExternalUrl(
    rawIssuer,
    "PROOD_OIDC_ISSUER",
    allowInsecureHttp,
    { preserveExact: true, rejectQueryOrHash: true },
  );

  const clientId = env.PROOD_OIDC_CLIENT_ID?.trim();
  if (!clientId) {
    throw new Error(
      "PROOD_OIDC_CLIENT_ID is required when PROOD_AUTH_PROFILE=enterprise",
    );
  }

  const clientSecret = env.PROOD_OIDC_CLIENT_SECRET?.trim() || undefined;
  const rawTokenAuthMethod = env.PROOD_OIDC_TOKEN_ENDPOINT_AUTH_METHOD?.trim();
  let tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod | undefined;
  if (rawTokenAuthMethod) {
    if (
      rawTokenAuthMethod !== "client_secret_post" &&
      rawTokenAuthMethod !== "client_secret_basic" &&
      rawTokenAuthMethod !== "none"
    ) {
      throw new Error(
        `Invalid PROOD_OIDC_TOKEN_ENDPOINT_AUTH_METHOD "${rawTokenAuthMethod}": expected "client_secret_post", "client_secret_basic", or "none"`,
      );
    }
    tokenEndpointAuthMethod = rawTokenAuthMethod;
  }
  const providerId =
    env.PROOD_OIDC_PROVIDER_ID?.trim() || `oidc:${issuer}`;
  if (providerId === "better-auth") {
    throw new Error(
      'PROOD_OIDC_PROVIDER_ID must not collide with "better-auth"',
    );
  }

  const discoveryUrl = env.PROOD_OIDC_DISCOVERY_URL?.trim()
    ? assertValidExternalUrl(
        env.PROOD_OIDC_DISCOVERY_URL.trim(),
        "PROOD_OIDC_DISCOVERY_URL",
        allowInsecureHttp,
        { preserveExact: true },
      )
    : `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;

  const authorizationEndpoint = env.PROOD_OIDC_AUTHORIZATION_ENDPOINT?.trim()
    ? assertValidExternalUrl(
        env.PROOD_OIDC_AUTHORIZATION_ENDPOINT.trim(),
        "PROOD_OIDC_AUTHORIZATION_ENDPOINT",
        allowInsecureHttp,
        { preserveExact: true },
      )
    : undefined;
  const tokenEndpoint = env.PROOD_OIDC_TOKEN_ENDPOINT?.trim()
    ? assertValidExternalUrl(
        env.PROOD_OIDC_TOKEN_ENDPOINT.trim(),
        "PROOD_OIDC_TOKEN_ENDPOINT",
        allowInsecureHttp,
        { preserveExact: true },
      )
    : undefined;
  const jwksUri = env.PROOD_OIDC_JWKS_URI?.trim()
    ? assertValidExternalUrl(
        env.PROOD_OIDC_JWKS_URI.trim(),
        "PROOD_OIDC_JWKS_URI",
        allowInsecureHttp,
        { preserveExact: true },
      )
    : undefined;
  const userinfoEndpoint = env.PROOD_OIDC_USERINFO_ENDPOINT?.trim()
    ? assertValidExternalUrl(
        env.PROOD_OIDC_USERINFO_ENDPOINT.trim(),
        "PROOD_OIDC_USERINFO_ENDPOINT",
        allowInsecureHttp,
        { preserveExact: true },
      )
    : undefined;

  const configuredScopes = parseList(env.PROOD_OIDC_SCOPES);
  const scopes =
    configuredScopes.length > 0
      ? Array.from(new Set(["openid", ...configuredScopes]))
      : ["openid", "profile", "email"];

  const configuredMcpScopes = parseList(env.PROOD_OIDC_MCP_SCOPES);
  const mcpScopes =
    configuredMcpScopes.length > 0
      ? Array.from(new Set(configuredMcpScopes))
      : ["openid", "profile", "email", MCP_READ_SCOPE, MCP_WRITE_SCOPE];

  const configuredAudiences = parseList(env.PROOD_OIDC_MCP_AUDIENCE);
  const mcpAudiences =
    configuredAudiences.length > 0
      ? configuredAudiences
      : [server.mcpResource];

  const requiredAcrValues = parseList(env.PROOD_OIDC_REQUIRED_ACR_VALUES);
  const requiredAmrValues = parseList(env.PROOD_OIDC_REQUIRED_AMR_VALUES);
  const sessionTtlSeconds = parsePositiveIntOr(
    env.PROOD_OIDC_SESSION_TTL_SECONDS,
    "PROOD_OIDC_SESSION_TTL_SECONDS",
    28_800,
    86_400 * 7,
  );
  const clockToleranceSeconds = parseNonNegativeIntOr(
    env.PROOD_OIDC_CLOCK_TOLERANCE_SECONDS,
    "PROOD_OIDC_CLOCK_TOLERANCE_SECONDS",
    30,
    300,
  );

  const breakGlassEnabled = parseBooleanFlag(
    env.PROOD_ENTERPRISE_BREAK_GLASS_ENABLED,
    "PROOD_ENTERPRISE_BREAK_GLASS_ENABLED",
    false,
  );
  const allowlistedEmails = parseList(env.PROOD_ENTERPRISE_BREAK_GLASS_EMAILS).map(
    normalizeEmail,
  );
  if (breakGlassEnabled && allowlistedEmails.length === 0) {
    throw new Error(
      "PROOD_ENTERPRISE_BREAK_GLASS_EMAILS must specify at least one admin email when break-glass is enabled",
    );
  }
  const breakGlassTtlSeconds = parsePositiveIntOr(
    env.PROOD_ENTERPRISE_BREAK_GLASS_SESSION_TTL_SECONDS,
    "PROOD_ENTERPRISE_BREAK_GLASS_SESSION_TTL_SECONDS",
    1_800,
    14_400,
  );

  return {
    issuer,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
    providerId,
    discoveryUrl,
    ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
    ...(jwksUri ? { jwksUri } : {}),
    ...(userinfoEndpoint ? { userinfoEndpoint } : {}),
    scopes,
    mcpScopes,
    mcpResource: server.mcpResource,
    mcpAudiences,
    requiredAcrValues,
    requiredAmrValues,
    sessionTtlSeconds,
    clockToleranceSeconds,
    allowInsecureHttp,
    breakGlass: {
      enabled: breakGlassEnabled,
      allowlistedEmails,
      sessionTtlSeconds: breakGlassTtlSeconds,
    },
  };
}
