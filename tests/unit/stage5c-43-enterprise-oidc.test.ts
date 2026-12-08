import { describe, expect, it, vi } from "vitest";
import {
  createIdentityUseCases,
  createMcpIdentityUseCase,
  createSystemIdGenerator,
  EmailVerificationRequiredError,
  IdentityConflictError,
  isIdentityConflictError,
  type UnitOfWork,
  type UserRecord,
} from "@prood/application";
import type { UserId } from "@prood/domain";
import {
  resolveAuthProfileFromEnv,
  resolveEnterpriseOidcConfigFromEnv,
} from "@prood/integration-enterprise-oidc";

describe("Stage 5C PR 43 Enterprise OIDC config validation", () => {
  it("resolves PROOD_AUTH_PROFILE fail-closed", () => {
    expect(resolveAuthProfileFromEnv({})).toBe("standalone");
    expect(resolveAuthProfileFromEnv({ PROOD_AUTH_PROFILE: "  " })).toBe(
      "standalone",
    );
    expect(resolveAuthProfileFromEnv({ PROOD_AUTH_PROFILE: "standalone" })).toBe(
      "standalone",
    );
    expect(resolveAuthProfileFromEnv({ PROOD_AUTH_PROFILE: "ENTERPRISE" })).toBe(
      "enterprise",
    );
    expect(() =>
      resolveAuthProfileFromEnv({ PROOD_AUTH_PROFILE: "okta" }),
    ).toThrow(/PROOD_AUTH_PROFILE/);
  });

  it("requires valid issuer and clientId and enforces HTTPS in production", () => {
    const server = {
      baseURL: "https://prood.example.com",
      mcpResource: "https://prood.example.com/mcp",
    };

    expect(() => resolveEnterpriseOidcConfigFromEnv({}, server)).toThrow(
      /PROOD_OIDC_ISSUER/,
    );

    expect(() =>
      resolveEnterpriseOidcConfigFromEnv(
        { PROOD_OIDC_ISSUER: "https://idp.example.com" },
        server,
      ),
    ).toThrow(/PROOD_OIDC_CLIENT_ID/);

    expect(() =>
      resolveEnterpriseOidcConfigFromEnv(
        {
          NODE_ENV: "production",
          PROOD_OIDC_ISSUER: "http://127.0.0.1:8080",
          PROOD_OIDC_CLIENT_ID: "prood-web",
        },
        server,
      ),
    ).toThrow(/https:\/\//);

    // Loopback HTTP allowed outside production
    const localCfg = resolveEnterpriseOidcConfigFromEnv(
      {
        NODE_ENV: "test",
        PROOD_OIDC_ISSUER: "http://127.0.0.1:8080/realms/prood/",
        PROOD_OIDC_CLIENT_ID: "prood-web",
      },
      server,
    );
    expect(localCfg.issuer).toBe("http://127.0.0.1:8080/realms/prood");
    expect(localCfg.discoveryUrl).toBe(
      "http://127.0.0.1:8080/realms/prood/.well-known/openid-configuration",
    );
    expect(localCfg.scopes).toEqual(["openid", "profile", "email"]);
    expect(localCfg.mcpAudiences).toEqual([server.mcpResource]);
    expect(localCfg.breakGlass.enabled).toBe(false);
    expect(localCfg.breakGlass.allowlistedEmails).toEqual([]);
  });

  it("enforces fail-closed break-glass allowlist and parses MFA & audience settings", () => {
    const server = {
      baseURL: "https://prood.example.com",
      mcpResource: "https://prood.example.com/mcp",
    };

    expect(() =>
      resolveEnterpriseOidcConfigFromEnv(
        {
          NODE_ENV: "production",
          PROOD_OIDC_ISSUER: "https://idp.example.com",
          PROOD_OIDC_CLIENT_ID: "prood-web",
          PROOD_ENTERPRISE_BREAK_GLASS_ENABLED: "true",
        },
        server,
      ),
    ).toThrow(/PROOD_ENTERPRISE_BREAK_GLASS_EMAILS/);

    expect(() =>
      resolveEnterpriseOidcConfigFromEnv(
        {
          PROOD_OIDC_ISSUER: "https://idp.example.com",
          PROOD_OIDC_CLIENT_ID: "prood-web",
          PROOD_OIDC_PROVIDER_ID: "better-auth",
        },
        server,
      ),
    ).toThrow(/better-auth/);

    const cfg = resolveEnterpriseOidcConfigFromEnv(
      {
        NODE_ENV: "production",
        PROOD_OIDC_ISSUER: "https://idp.example.com",
        PROOD_OIDC_CLIENT_ID: "prood-web",
        PROOD_OIDC_CLIENT_SECRET: "super-secret",
        PROOD_OIDC_PROVIDER_ID: "okta-prod",
        PROOD_OIDC_SCOPES: "tasks:read tasks:write",
        PROOD_OIDC_MCP_AUDIENCE: "https://prood.example.com/mcp, api://prood",
        PROOD_OIDC_REQUIRED_ACR_VALUES: "urn:okta:loa:2fa:any",
        PROOD_OIDC_REQUIRED_AMR_VALUES: "mfa",
        PROOD_OIDC_SESSION_TTL_SECONDS: "3600",
        PROOD_OIDC_CLOCK_TOLERANCE_SECONDS: "15",
        PROOD_ENTERPRISE_BREAK_GLASS_ENABLED: "true",
        PROOD_ENTERPRISE_BREAK_GLASS_EMAILS: " Admin@Example.com ,ops@example.com ",
        PROOD_ENTERPRISE_BREAK_GLASS_SESSION_TTL_SECONDS: "900",
      },
      server,
    );

    expect(cfg.providerId).toBe("okta-prod");
    expect(cfg.clientSecret).toBe("super-secret");
    expect(cfg.scopes).toEqual(["openid", "tasks:read", "tasks:write"]);
    expect(cfg.mcpAudiences).toEqual([
      "https://prood.example.com/mcp",
      "api://prood",
    ]);
    expect(cfg.requiredAcrValues).toEqual(["urn:okta:loa:2fa:any"]);
    expect(cfg.requiredAmrValues).toEqual(["mfa"]);
    expect(cfg.sessionTtlSeconds).toBe(3600);
    expect(cfg.clockToleranceSeconds).toBe(15);
    expect(cfg.breakGlass).toEqual({
      enabled: true,
      allowlistedEmails: ["admin@example.com", "ops@example.com"],
      sessionTtlSeconds: 900,
    });
  });
});

describe("Stage 5C PR 43 cross-IdP collision & unverified email guards", () => {
  const existingUser: UserRecord = {
    id: "usr_01JAAAAAAAAAAAAAAAAAAAAAAA" as UserId,
    email: "alice@example.com",
    displayName: "Alice",
    isInstanceAdmin: false,
    disabledAt: null,
    tokensValidAfter: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  function makeMockUow(overrides: {
    byIdentity?: UserRecord | null;
    byEmail?: UserRecord | null;
    identitiesForUser?: Array<{
      authProvider: string;
      authSubject: string;
      userId: UserId;
      createdAt: string;
    }>;
  }) {
    const linkAuthIdentity = vi.fn(async () => undefined);
    const createUser = vi.fn(async (input) => ({
      ...existingUser,
      id: input.id,
      email: input.email,
      displayName: input.displayName,
    }));
    const repos = {
      users: {
        findByAuthIdentity: vi.fn(async () => overrides.byIdentity ?? null),
        findByEmail: vi.fn(async () => overrides.byEmail ?? null),
        listAuthIdentitiesForUser: vi.fn(
          async () => overrides.identitiesForUser ?? [],
        ),
        create: createUser,
        linkAuthIdentity,
      },
      memberships: {
        listSummariesForUser: vi.fn(async () => []),
      },
    };
    const uow = {
      run: async (fn: (r: typeof repos) => Promise<unknown>) => fn(repos),
    } as unknown as UnitOfWork;
    return { uow, repos, linkAuthIdentity, createUser };
  }

  it("rejects verified email claim from a different IdP without auto-linking", async () => {
    const { uow, linkAuthIdentity, createUser } = makeMockUow({
      byIdentity: null,
      byEmail: existingUser,
      identitiesForUser: [
        {
          authProvider: "better-auth",
          authSubject: "ba_subj_1",
          userId: existingUser.id,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    const useCases = createIdentityUseCases({
      uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date("2026-12-09T00:00:00.000Z") },
    });

    await expect(
      useCases.resolveProodUser({
        sessionId: "ent_test_1",
        authProvider: "oidc:https://idp-b.example.com",
        authSubject: "idp-b-sub-999",
        email: "alice@example.com",
        emailVerified: true,
        name: "Alice Attacker",
        expiresAt: "2026-12-09T08:00:00.000Z",
      }),
    ).rejects.toSatisfy((err) => isIdentityConflictError(err) && err instanceof IdentityConflictError);

    expect(linkAuthIdentity).not.toHaveBeenCalled();
    expect(createUser).not.toHaveBeenCalled();
  });

  it("rejects unverified external email even when no existing Prood user shares the email", async () => {
    const { uow, linkAuthIdentity, createUser } = makeMockUow({
      byIdentity: null,
      byEmail: null,
    });

    const useCases = createIdentityUseCases({
      uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date("2026-12-09T00:00:00.000Z") },
    });

    await expect(
      useCases.resolveProodUser({
        sessionId: "ent_test_2",
        authProvider: "oidc:https://idp.example.com",
        authSubject: "sub-unverified",
        email: "newuser@example.com",
        emailVerified: false,
        name: "Unverified User",
        expiresAt: "2026-12-09T08:00:00.000Z",
      }),
    ).rejects.toBeInstanceOf(EmailVerificationRequiredError);

    expect(createUser).not.toHaveBeenCalled();
    expect(linkAuthIdentity).not.toHaveBeenCalled();
  });

  it("propagates token.authProvider in createMcpIdentityUseCase instead of hardcoding better-auth", async () => {
    const { uow, repos } = makeMockUow({
      byIdentity: existingUser,
    });
    const mcpIdentity = createMcpIdentityUseCase({
      uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date("2026-12-09T00:00:00.000Z") },
    });

    await mcpIdentity.whoami(
      {
        authProvider: "oidc:https://idp.example.com",
        subject: "sub_oidc_1",
        clientId: "ext-mcp-client",
        scopes: ["openid", "profile"],
        audience: "https://prood.example.com/mcp",
        expiresAt: 1_900_000_000,
        issuer: "https://idp.example.com",
        email: "alice@example.com",
        emailVerified: true,
      },
      "https://prood.example.com/mcp",
    );

    expect(repos.users.findByAuthIdentity).toHaveBeenCalledWith(
      "oidc:https://idp.example.com",
      "sub_oidc_1",
    );
  });
});
