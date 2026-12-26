import { afterEach, describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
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
import { MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@prood/contracts";
import type { UserId } from "@prood/domain";
import {
  resolveAuthProfileFromEnv,
  resolveEnterpriseOidcConfigFromEnv,
} from "@prood/integration-enterprise-oidc";
import { runAdminCli } from "@prood/server";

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

    // Loopback HTTP allowed outside production; exact issuer trailing slash preserved
    const localCfg = resolveEnterpriseOidcConfigFromEnv(
      {
        NODE_ENV: "test",
        PROOD_OIDC_ISSUER: "http://127.0.0.1:8080/realms/prood/",
        PROOD_OIDC_CLIENT_ID: "prood-web",
      },
      server,
    );
    expect(localCfg.issuer).toBe("http://127.0.0.1:8080/realms/prood/");
    expect(localCfg.discoveryUrl).toBe(
      "http://127.0.0.1:8080/realms/prood/.well-known/openid-configuration",
    );
    expect(localCfg.scopes).toEqual(["openid", "profile", "email"]);
    expect(localCfg.mcpScopes).toEqual([
      "openid",
      "profile",
      "email",
      MCP_READ_SCOPE,
      MCP_WRITE_SCOPE,
    ]);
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
        PROOD_OIDC_DISCOVERY_URL: "https://idp.example.com/custom/",
        PROOD_OIDC_AUTHORIZATION_ENDPOINT: "https://idp.example.com/oauth2/authorize/",
        PROOD_OIDC_TOKEN_ENDPOINT: "https://idp.example.com/oauth2/token/",
        PROOD_OIDC_JWKS_URI: "https://idp.example.com/oauth2/keys/",
        PROOD_OIDC_USERINFO_ENDPOINT: "https://idp.example.com/oauth2/userinfo/",
        PROOD_OIDC_SCOPES: "openid profile",
        PROOD_OIDC_MCP_SCOPES: "prood:read prood:write",
        PROOD_OIDC_TOKEN_ENDPOINT_AUTH_METHOD: "client_secret_basic",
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
    expect(cfg.discoveryUrl).toBe("https://idp.example.com/custom/");
    expect(cfg.authorizationEndpoint).toBe(
      "https://idp.example.com/oauth2/authorize/",
    );
    expect(cfg.tokenEndpoint).toBe("https://idp.example.com/oauth2/token/");
    expect(cfg.jwksUri).toBe("https://idp.example.com/oauth2/keys/");
    expect(cfg.userinfoEndpoint).toBe(
      "https://idp.example.com/oauth2/userinfo/",
    );
    expect(cfg.clientSecret).toBe("super-secret");
    expect(cfg.scopes).toEqual(["openid", "profile"]);
    expect(cfg.mcpScopes).toEqual(["prood:read", "prood:write"]);
    expect(cfg.tokenEndpointAuthMethod).toBe("client_secret_basic");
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

describe("@prood/web ProodLoginFormElement Enterprise profile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches /api/v1/auth/profile, renders SSO link, hides local login tabs, and submits break-glass when enabled", async () => {
    vi.resetModules();
    const win = new Window({ url: "https://prood.example.com/projects/123?view=board" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("CustomEvent", win.CustomEvent);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("customElements", win.customElements);

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/auth/profile") {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            profile: "enterprise",
            localPasswordLoginEnabled: false,
            oidcLoginPath: "/api/auth/enterprise/login",
            breakGlassEnabled: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/auth/enterprise/break-glass" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            breakGlass: true,
            user: { id: "usr_1", email: "admin@example.com", isInstanceAdmin: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const web = await import("@prood/web");
    web.registerProodLoginForm();
    const formEl = doc.createElement("prood-login-form") as unknown as InstanceType<
      typeof web.ProodLoginFormElement
    >;
    formEl.setI18n(web.createI18n());
    doc.body.appendChild(formEl as unknown as Node);

    // Wait for async profile load + re-render
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
      if (doc.querySelector('[data-auth-profile="enterprise"]') !== null) {
        break;
      }
    }

    const ssoLink = doc.querySelector<HTMLAnchorElement>(
      "[data-enterprise-sso-link]",
    );
    expect(ssoLink).not.toBeNull();
    expect(ssoLink?.getAttribute("href")).toBe(
      "/api/auth/enterprise/login?return_to=%2Fprojects%2F123%3Fview%3Dboard",
    );
    expect(doc.querySelector("[data-auth-mode-tab]")).toBeNull();
    expect(doc.querySelector("[data-break-glass-form]")).toBeNull();

    // Expand Break-Glass form and authenticate
    const toggleBtn = doc.querySelector<HTMLButtonElement>(
      "[data-break-glass-toggle]",
    )!;
    expect(toggleBtn).not.toBeNull();
    toggleBtn.click();

    const bgForm = doc.querySelector("[data-break-glass-form]");
    expect(bgForm).not.toBeNull();

    let authedCount = 0;
    (formEl as unknown as HTMLElement).addEventListener("prood-authenticated", () => {
      authedCount += 1;
    });
    formEl.setCredentials("admin@example.com", "EmergencyPass123!");
    await formEl.submitBreakGlass();

    expect(authedCount).toBe(1);
    const bgCall = fetchMock.mock.calls.find(
      ([url]) => url === "/api/auth/enterprise/break-glass",
    );
    expect(bgCall).toBeTruthy();
  });

  it("prevents /login SSO redirect loops, uses separate break-glass class, surfaces structured error.messageKey, and accepts leading -- in admin CLI (Hardening-5Cc)", async () => {
    const win = new Window({ url: "https://prood.example.com/login?foo=bar" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("CustomEvent", win.CustomEvent);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("customElements", win.customElements);

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/auth/profile") {
        return new Response(
          JSON.stringify({
            profile: "enterprise",
            localPasswordLoginEnabled: false,
            oidcLoginPath: "/api/auth/enterprise/login",
            breakGlassEnabled: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/auth/sign-in/email") {
        return new Response(
          JSON.stringify({
            error: {
              code: "AUDIT_BACKPRESSURE",
              status: 503,
              messageKey: "error.auditBackpressure",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const web = await import("@prood/web");
    web.registerProodLoginForm();
    const formEl = doc.createElement("prood-login-form") as unknown as InstanceType<
      typeof web.ProodLoginFormElement
    >;
    const i18n = web.createI18n();
    formEl.setI18n(i18n);
    doc.body.appendChild(formEl as unknown as Node);

    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
      if (doc.querySelector('[data-auth-profile="enterprise"]') !== null) break;
    }

    const ssoHref = doc
      .querySelector<HTMLAnchorElement>("[data-enterprise-sso-link]")
      ?.getAttribute("href");
    expect(ssoHref).toBe("/api/auth/enterprise/login?return_to=%2F");

    doc.querySelector<HTMLButtonElement>("[data-break-glass-toggle]")!.click();
    const bgForm = doc.querySelector<HTMLFormElement>("[data-break-glass-form]")!;
    expect(bgForm.classList.contains("prood-break-glass-form")).toBe(true);
    expect(bgForm.classList.contains("prood-login-form")).toBe(false);

    formEl.setAuthProfile({
      profile: "standalone",
      localPasswordLoginEnabled: true,
      oidcLoginPath: null,
      breakGlassEnabled: false,
    });
    formEl.setCredentials("user@example.com", "Password123!");
    await formEl.submit();
    expect(formEl.getErrorMessage()).toBe(i18n.t("error.auditBackpressure"));

    const lines: string[] = [];
    const exitCode = await runAdminCli(
      ["admin", "--", "external-admin"],
      {
        // The CLI migrates the database before validating command arguments.
        env: { NODE_ENV: "test", PROOD_DB_DRIVER: "sqlite", PROOD_SQLITE_PATH: ":memory:" },
        writeLine: (line) => lines.push(line),
      },
    );
    expect(exitCode).toBe(1);
    expect(lines[0]).not.toContain("Unknown command");
    expect(lines[0]).toContain("external-admin");
  });
});
