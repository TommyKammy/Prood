import { integrationRoutes } from "./routes/integration-tasks.js";
import { registerWorkerBoundary, registerWorkerAdmin, type WorkerService } from "./routes/workers.js";
import { parseTokenRequest } from "./business-app-token.js";
import { Hono } from "hono";
import { routePath } from "hono/route";
import {
  createAiUseCases,
  createAttachmentUseCases,
  createAuditUseCases,
  createHealthCheckUseCase,
  createIdentityUseCases,
  createRealtimeUseCases,
  createRulePublicationUseCases,
  createWorkUseCases,
  createWorkflowApprovalUseCases,
  isAuditBackpressureError,
  isEmailVerificationRequiredError,
  isIdentityConflictError,
  isUserDisabledError,
  type AiNoteCreatorPort,
  type AiSecretCipherPort,
  type AttachmentStoragePort,
  type AuditBackpressureGuard,
  type AuditLogReaderPort,
  type AuthPort,
  type AuthProfile,
  type AuthProfileInfo,
  type AuthorizationEvaluatorPort,
  type AutomationHttpExecutorPort,
  type Clock,
  type DatabaseHealthPort,
  type DraflowPublicationPort,
  type IdGenerator,
  type LlmGatewayPort,
  type McpHttpHandler,
  type McpTokenVerifier,
  type RealtimeHub,
  type TelemetryPort,
  type TelemetrySpanHandle,
  type UnitOfWork,
  type WorkflowApprovalUseCases,
} from "@prood/application";
import { CONTRACT_VERSION } from "@prood/contracts";
import { createDashboardUseCases } from "@prood/feature-dashboard/server";
import {
  createKnowledgeUseCases,
  createPlainTextNoteDocJson,
} from "@prood/feature-knowledge/server";
import {
  ReplayRejected,
  isValidEntityId,
  normalizeHttpRouteTemplate,
  parseTraceparent,
  sanitizeCorrelationId,
  type LocaleCode,
} from "@prood/domain";
import {
  applyAuditBackpressureHeaders,
  UnknownInputFields,
  createActorResolver,
  createMutatingApiGuardMiddleware,
  createRouteRateLimiter,
  createSessionMiddleware,
  createTrustedOriginMiddleware,
  errorBody,
  sendWorkResult,
  type AppEnv,
  type RouteRateLimitOptions,
} from "./middleware.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAiRoutes } from "./routes/ai.js";
import { registerAttachmentRoutes } from "./routes/attachments.js";
import { registerAuditRoutes } from "./routes/audit.js";
import { registerAutomationRoutes } from "./routes/automation.js";
import { registerCollaborationRoutes } from "./routes/collaboration.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import {
  registerDevFlowRoutes,
  registerGithubWebhookReceiverRoute,
} from "./routes/dev-flow.js";
import { registerMessageRoutes } from "./routes/messages.js";
import { registerNoteRoutes } from "./routes/notes.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerPortfolioRoutes } from "./routes/portfolios.js";
import { registerProfileRoutes } from "./routes/profile.js";
import { registerRealtimeRoutes } from "./routes/realtime.js";
import { registerRulePublicationRoutes } from "./routes/rules.js";
import { registerScheduleRoutes } from "./routes/schedules.js";
import { registerUiPreferencesRoutes } from "./routes/ui-preferences.js";
import { registerWorkRoutes } from "./routes/work.js";

export interface RealtimeAppOptions {
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  retryMs?: number;
  retentionMs?: number;
  maxEvents?: number;
  maxBufferedBytes?: number;
  maxBackpressureMs?: number;
  /** Session revalidation cache for SSE drains. Defaults to 1000ms; 0 disables. */
  sessionCacheTtlMs?: number;
  shutdownSignal?: AbortSignal;
}

export interface AppDeps {
  workerService?: WorkerService;
  lunaAnnouncementProjectId?: string;
  businessAppHttps?: boolean;
  integrationBaseUrl?: string;
  sourceUrlPolicy?: import("@prood/domain").SourceUrlPolicy;
  timelineHistory?: { newer: boolean; summary: boolean; navigation?: boolean; bookmark?: boolean };
  operatorConsole?: string;
  clock: Clock;
  dbHealth: DatabaseHealthPort;
  locale?: LocaleCode;
  authProfile?: AuthProfile;
  enterpriseBreakGlassEnabled?: boolean;
  auth?: AuthPort;
  uow?: UnitOfWork;
  idGenerator?: IdGenerator;
  mcpAuth?: McpTokenVerifier;
  mcpHandler?: McpHttpHandler;
  trustedOrigins?: string[];
  realtimeHub?: RealtimeHub;
  realtime?: RealtimeAppOptions;
  /**
   * Pure audit read port injected from the Node entrypoint. It is deliberately
   * typed as an application port so this module never imports the Retraced
   * integration (Cloudflare Workers portability boundary).
   */
  auditLog?: AuditLogReaderPort;
  draflowPublication?: DraflowPublicationPort;
  automationHttpExecutor?: AutomationHttpExecutorPort;
  /**
   * Pure Web-Standard attachment storage port injected from the Node entrypoint
   * so `app.ts` never imports Node filesystem or S3 adapters directly.
   */
  attachmentStorage?: AttachmentStoragePort;
  attachmentMaxBytes?: number;
  noteMaxBytes?: number;
  /**
   * Optional pre-constructed workflow approval use cases so contract tests and
   * embedded workers can share the same instance (and fault hooks) as the HTTP app.
   */
  workflowApprovals?: WorkflowApprovalUseCases;
  /**
   * Pure Web-Standard LLM gateway & secret cipher ports injected from the Node
   * entrypoint so `app.ts` never imports `@prood/integration-llm` directly.
   */
  llmGateway?: LlmGatewayPort;
  aiSecretCipher?: AiSecretCipherPort;
  /**
   * Optional per-route mutation rate limiting for Stage 4 endpoints
   * (automation, schedules, notifications). Defaults to 120 req / 60s per user.
   */
  routeRateLimit?: RouteRateLimitOptions | false;
  authzEvaluator?: AuthorizationEvaluatorPort;
  telemetry?: TelemetryPort;
  auditBackpressure?: AuditBackpressureGuard;
}

/**
 * Web-Standard Hono application with zero Node-specific, Better-Auth, FastMCP,
 * or DB-driver imports. See docs/adr-0001-cloudflare-workers-portability.md.
 */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const getHealth = createHealthCheckUseCase(deps);
  const telemetry = deps.telemetry;

  app.use("*", async (c, next) => {
    const startMs = Date.now();
    const workerEndpoint = c.req.path.startsWith("/api/worker/");
    const tokenEndpoint = workerEndpoint || c.req.path.startsWith("/api/integrations/");
    const correlationId = (tokenEndpoint ? null :
      sanitizeCorrelationId(c.req.header("x-correlation-id")) ??
      sanitizeCorrelationId(c.req.header("x-request-id"))) ??
      deps.idGenerator?.next("evt") ??
      `cor_${startMs.toString(36)}`;
    if (tokenEndpoint) c.header("x-correlation-id", correlationId);
    const operationId = tokenEndpoint ? null :
      sanitizeCorrelationId(c.req.header("idempotency-key")) ??
      sanitizeCorrelationId(c.req.header("x-operation-id"));
    let span: TelemetrySpanHandle | undefined;
    const channel: "http" | "mcp" | "webhook" = c.req.path.startsWith("/mcp")
      ? "mcp"
      : c.req.path.startsWith("/api/webhooks/")
        ? "webhook"
        : "http";
    try {
      span = telemetry?.startSpan({
        name: `http ${c.req.method.toUpperCase()}`,
        kind: "server",
        parentTraceparent: tokenEndpoint && !workerEndpoint ? null : c.req.header("traceparent") ?? null,
        correlationId,
        operationId,
        attributes: {
          "http.request.method": c.req.method.toUpperCase(),
          "http.route": normalizeHttpRouteTemplate(c.req.path),
          "prood.channel": channel,
        },
      });
    } catch {
      span = undefined;
    }

    try {
      await next();
      if (c.error) {
        try {
          span?.recordException(c.error);
        } catch {
          // telemetry failures must never impact request handling
        }
      }
    } catch (error) {
      try {
        span?.recordException(error);
      } catch {
        // telemetry failures must never impact request handling
      }
      throw error;
    } finally {
      try {
        c.res.headers.set("x-correlation-id", correlationId);
        if (span && parseTraceparent(span.traceparent) !== null) {
          c.res.headers.set("traceparent", span.traceparent);
        }
      } catch {
        // ignore header mutation errors on immutable responses
      }
      const statusCode = c.res?.status ?? 500;
      const matched = (() => {
        try {
          return routePath(c);
        } catch {
          return "";
        }
      })();
      const isWildcardMatch = !matched || matched === "*" || matched.endsWith("/*");
      const routeTemplate =
        matched === "/mcp" || matched === "/mcp/*"
          ? statusCode === 404
            ? "/unmatched"
            : "/mcp"
          : !isWildcardMatch
            ? matched
            : statusCode === 404
              ? "/unmatched"
              : normalizeHttpRouteTemplate(c.req.path);
      const durationMs = Math.max(0, Date.now() - startMs);
      try {
        span?.end(statusCode >= 500 ? "error" : "ok", {
          "http.route": routeTemplate,
          "http.response.status_code": statusCode,
        });
        telemetry?.recordHttpRequest({
          method: c.req.method.toUpperCase(),
          route: routeTemplate,
          statusCode,
          durationMs,
          channel,
        });
      } catch {
        // telemetry errors must never fail HTTP responses
      }
    }
  });

  let workerGateway: ReturnType<typeof createAiUseCases> | null = null;
  registerWorkerBoundary(app, deps.workerService, deps.businessAppHttps === true,
    deps.auditBackpressure?.policy.retryAfterSeconds, () => workerGateway);

  app.onError((err, c) => {
    if (err instanceof ReplayRejected) {
      return c.json(errorBody(err.code === "INVALID_INPUT" ? "VALIDATION_ERROR" : err.code,
        err.status === 400 ? "error.validation" : "error.replayUnavailable",
        { details: { retryable: false } }), err.status);
    }
    if (err instanceof UnknownInputFields) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation", {
        details: { fields: err.fields },
      }), 400);
    }
    if (isAuditBackpressureError(err)) {
      applyAuditBackpressureHeaders(c, err.details);
      return c.json(
        errorBody(err.code, err.messageKey, { details: err.details }),
        503,
      );
    }
    return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
  });

  async function replayPolicy() {
    if (!deps.uow) return undefined;
    const window = await deps.uow.run(repos => repos.idempotency?.replayWindow?.() ?? Promise.resolve(undefined));
    return window && { format: "p1" as const, generation: window.generation,
      serverTimeMs: window.dbNowMs, legacyCutoverMs: window.legacyCutoverMs,
      integrationCutoverMs: window.integrationCutoverMs ?? null, workerCutoverMs: window.workerCutoverMs ?? null };
  }

  app.get("/api/v1/replay-policy", async c => {
    c.header("Cache-Control", "no-store");
    const policy = await replayPolicy();
    if (!policy) return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 503);
    return c.json(policy);
  });

  app.get("/healthz", async (c) => {
    const health = await getHealth();
    return c.json({ status: health.status, dbDriver: health.dbDriver });
  });

  app.get("/api/v1/health", async (c) => {
    const health = await getHealth();
    return c.json(health);
  });

  const authProfile: AuthProfile = deps.authProfile ?? "standalone";
  const enterpriseBreakGlassEnabled = Boolean(
    deps.enterpriseBreakGlassEnabled,
  );
  app.get("/api/v1/auth/profile", async (c) => {
    c.header("Cache-Control", "no-store");
    let bootstrapRequired: boolean | undefined =
      authProfile === "enterprise" ? false : undefined;
    if (authProfile === "standalone" && deps.uow) {
      try {
        const activeAdmins = await deps.uow.run((repos) =>
          repos.users.countActiveInstanceAdmins(),
        );
        bootstrapRequired = activeAdmins === 0;
      } catch {
        bootstrapRequired = undefined;
      }
    }
    const info: AuthProfileInfo = {
      contractVersion: CONTRACT_VERSION,
      profile: authProfile,
      localPasswordLoginEnabled: authProfile === "standalone",
      oidcLoginPath:
        authProfile === "enterprise" ? "/api/auth/enterprise/login" : null,
      breakGlassEnabled:
        authProfile === "enterprise" && enterpriseBreakGlassEnabled,
      ...(bootstrapRequired !== undefined ? { bootstrapRequired } : {}),
    };
    return c.json(info, 200);
  });

  if (deps.mcpAuth) {
    const mcpAuth = deps.mcpAuth;
    app.get("/.well-known/oauth-protected-resource", (c) =>
      c.json(mcpAuth.getProtectedResourceMetadata()),
    );
    app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
      c.json(mcpAuth.getProtectedResourceMetadata()),
    );
    if (authProfile === "standalone") {
      app.get("/.well-known/oauth-authorization-server", async (c) =>
        c.json(await mcpAuth.getAuthorizationServerMetadata()),
      );
      app.get("/.well-known/oauth-authorization-server/api/auth", async (c) =>
        c.json(await mcpAuth.getAuthorizationServerMetadata()),
      );
    }
  }

  if (deps.mcpHandler) {
    const mcpHandler = deps.mcpHandler;
    app.all("/mcp", (c) => mcpHandler.handleRequest(c.req.raw));
    app.all("/mcp/*", (c) => mcpHandler.handleRequest(c.req.raw));
  }

  if (deps.auth) {
    const auth = deps.auth;
    const hasCoreDeps = Boolean(deps.uow && deps.idGenerator);
    const identityUseCases = hasCoreDeps
      ? createIdentityUseCases({
          uow: deps.uow!,
          idGenerator: deps.idGenerator!,
          clock: deps.clock,
        })
      : null;
    const workUseCases = hasCoreDeps
      ? createWorkUseCases({
          ...(deps.sourceUrlPolicy && { sourceUrlPolicy: deps.sourceUrlPolicy }),
          uow: deps.uow!,
          idGenerator: deps.idGenerator!,
          clock: deps.clock,
          realtimeHub: deps.realtimeHub,
          auth,
          ...(deps.auditLog ? { auditLog: deps.auditLog } : {}),
          ...(deps.draflowPublication
            ? { draflowPublication: deps.draflowPublication }
            : {}),
          ...(deps.automationHttpExecutor
            ? { automationHttpExecutor: deps.automationHttpExecutor }
            : {}),
          ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
          ...(deps.aiSecretCipher ? { secretCipher: deps.aiSecretCipher } : {}),
          ...(deps.auditBackpressure
            ? { auditBackpressure: deps.auditBackpressure }
            : {}),
        })
      : null;
    if (workUseCases && deps.businessAppHttps) {
      if (deps.integrationBaseUrl) integrationRoutes(app, workUseCases, deps.integrationBaseUrl);
      app.post("/api/integrations/oauth/token", async c => {
        c.header("Cache-Control", "no-store");
        c.header("Pragma", "no-cache");
        try {
          const input = await parseTokenRequest(c.req.raw);
          const result = await workUseCases.issueBusinessAppToken(input);
          if ("accessToken" in result) {
            return c.json({ access_token: result.accessToken, token_type: result.tokenType,
              expires_in: result.expiresIn }, 200);
          }
          if (result.error === "rate_limited") {
            c.header("Retry-After", String(result.retryAfter));
            return c.json({ error: "rate_limited" }, 429);
          }
          if (result.error === "invalid_client") {
            c.header("WWW-Authenticate", 'Basic realm="prood-integrations"');
            return c.json({ error: result.error }, 401);
          }
          return c.json({ error: result.error }, 400);
        } catch (error) {
          if (isAuditBackpressureError(error)) applyAuditBackpressureHeaders(c, error.details);
          return c.json({ error: "temporarily_unavailable" }, 503);
        }
      });
    }
    const realtimeUseCases = hasCoreDeps
      ? createRealtimeUseCases({
          uow: deps.uow!,
          idGenerator: deps.idGenerator!,
          clock: deps.clock,
          retentionMs: deps.realtime?.retentionMs,
          maxEvents: deps.realtime?.maxEvents,
          ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
        })
      : null;
    const auditUseCases = hasCoreDeps
      ? createAuditUseCases({
          uow: deps.uow!,
          idGenerator: deps.idGenerator!,
          clock: deps.clock,
          ...(deps.auditLog ? { auditLog: deps.auditLog } : {}),
          ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
        })
      : null;
    const dashboardUseCases = hasCoreDeps
      ? createDashboardUseCases({
          uow: deps.uow!,
          clock: deps.clock,
          ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
        })
      : null;
    const knowledgeUseCases = hasCoreDeps
      ? createKnowledgeUseCases({
          uow: deps.uow!,
          idGenerator: deps.idGenerator!,
          clock: deps.clock,
          realtimeHub: deps.realtimeHub,
          ...(deps.noteMaxBytes !== undefined
            ? { maxNoteBytes: deps.noteMaxBytes }
            : {}),
          ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
          ...(deps.auditBackpressure
            ? { auditBackpressure: deps.auditBackpressure }
            : {}),
        })
      : null;
    const attachmentUseCases =
      hasCoreDeps && deps.attachmentStorage
        ? createAttachmentUseCases({
            uow: deps.uow!,
            idGenerator: deps.idGenerator!,
            clock: deps.clock,
            storage: deps.attachmentStorage,
            ...(deps.attachmentMaxBytes !== undefined
              ? { maxBytes: deps.attachmentMaxBytes }
              : {}),
            ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
            ...(deps.auditBackpressure
              ? { auditBackpressure: deps.auditBackpressure }
              : {}),
          })
        : null;
    const workflowApprovalUseCases =
      deps.workflowApprovals ??
      (hasCoreDeps
        ? createWorkflowApprovalUseCases({
            uow: deps.uow!,
            idGenerator: deps.idGenerator!,
            clock: deps.clock,
            realtimeHub: deps.realtimeHub,
            ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
            ...(deps.auditBackpressure
              ? { auditBackpressure: deps.auditBackpressure }
              : {}),
          })
        : null);
    const rulePublicationUseCases = hasCoreDeps
      ? createRulePublicationUseCases({
          uow: deps.uow!,
          idGenerator: deps.idGenerator!,
          clock: deps.clock,
          ...(deps.auditBackpressure
            ? { auditBackpressure: deps.auditBackpressure }
            : {}),
        })
      : null;
    const aiNoteCreator: AiNoteCreatorPort | undefined = knowledgeUseCases
      ? {
          async createPlainTextNote(input) {
            const docJson = createPlainTextNoteDocJson(
              input.title,
              input.paragraphs.join("\n"),
            );
            const created = await knowledgeUseCases.createNote(
              input.actor,
              input.workspaceId,
              {
                title: input.title,
                projectId: input.projectId,
                docJson,
              },
              null,
              input.sources,
            );
            if (!created.ok) {
              return {
                ok: false as const,
                status:
                  created.status === 422 || created.status === 503
                    ? 400
                    : created.status,
                code: created.code,
                messageKey: created.messageKey,
              };
            }
            return {
              ok: true as const,
              note: {
                id: created.data.note.id,
                title: created.data.note.title,
                projectId: created.data.note.projectId,
              },
            };
          },
        }
      : undefined;
    const aiUseCases = hasCoreDeps
      ? createAiUseCases({
          lunaAnnouncementProjectId: deps.lunaAnnouncementProjectId,
          uow: deps.uow!,
          idGenerator: deps.idGenerator!,
          clock: deps.clock,
          ...(deps.llmGateway ? { llmGateway: deps.llmGateway } : {}),
          ...(deps.aiSecretCipher
            ? { aiSecretCipher: deps.aiSecretCipher }
            : {}),
          ...(aiNoteCreator ? { aiNoteCreator } : {}),
          ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
          ...(deps.auditBackpressure
            ? { auditBackpressure: deps.auditBackpressure }
            : {}),
          ...(deps.realtimeHub ? { realtimeHub: deps.realtimeHub } : {}),
        })
      : null;

    workerGateway = aiUseCases;

    async function recordAuthFailure(
      path: string,
      reasonCode: string,
      detail?: string,
    ): Promise<void> {
      if (!workUseCases) {
        return;
      }
      try {
        await workUseCases.recordEntryAuthFailure({
          channel: "web",
          path,
          reasonCode,
          detail,
        });
      } catch {
        // Keep HTTP error response deterministic even if outbox logging fails
      }
    }

    const api = new Hono<AppEnv>();

    const trustedOriginMiddleware = createTrustedOriginMiddleware(
      deps.trustedOrigins,
      recordAuthFailure,
    );
    const mutatingApiGuard = createMutatingApiGuardMiddleware(recordAuthFailure);
    if (trustedOriginMiddleware) {
      api.use("/api/v1/*", trustedOriginMiddleware);
      if (authProfile === "enterprise") {
        api.use("/api/auth/enterprise/break-glass", trustedOriginMiddleware);
        api.use("/api/auth/sign-out", trustedOriginMiddleware);
      }
    }
    api.use("/api/v1/*", mutatingApiGuard);
    if (authProfile === "enterprise") {
      api.use("/api/auth/enterprise/break-glass", mutatingApiGuard);
      api.use("/api/auth/sign-out", mutatingApiGuard);
    }

    async function readClonedJsonBody(
      request: Request,
    ): Promise<Record<string, unknown> | null> {
      try {
        const parsed = (await request.clone().json()) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return null;
        }
        return parsed as Record<string, unknown>;
      } catch {
        return null;
      }
    }

    api.all("/api/auth/*", async (c) => {
      const method = c.req.method.toUpperCase();
      const path = c.req.path;

      if (authProfile === "enterprise") {
        if (path === "/api/auth/sign-up/email") {
          await recordAuthFailure(path, "LOCAL_SIGNUP_DISABLED_IN_ENTERPRISE");
          return c.json(errorBody("FORBIDDEN", "error.enterpriseAuthOnly"), 403);
        }
        if (path === "/api/auth/sign-in/email") {
          await recordAuthFailure(path, "LOCAL_SIGNIN_DISABLED_IN_ENTERPRISE");
          return c.json(errorBody("FORBIDDEN", "error.enterpriseAuthOnly"), 403);
        }
        if (path.startsWith("/api/auth/oauth2/") || path === "/api/auth/oauth2") {
          await recordAuthFailure(path, "LOCAL_OAUTH_DISABLED_IN_ENTERPRISE");
          return c.json(
            errorBody("FORBIDDEN", "error.enterpriseOAuthDisabled"),
            403,
          );
        }
        if (path === "/api/auth/jwks") {
          return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
        }
        if (path === "/api/auth/enterprise/break-glass" && method !== "POST") {
          return c.json(errorBody("VALIDATION_ERROR", "error.methodNotAllowed"), 405);
        }
        if (
          method === "POST" &&
          path === "/api/auth/enterprise/break-glass" &&
          !enterpriseBreakGlassEnabled
        ) {
          await workUseCases?.recordBreakGlassEvent({
            outcome: "denied",
            path,
            reasonCode: "BREAK_GLASS_DISABLED",
          });
          return c.json(errorBody("FORBIDDEN", "error.breakGlassDisabled"), 403);
        }
        return auth.handler(c.req.raw);
      }

      if (method === "POST" && path === "/api/auth/sign-up/email") {
        if (!workUseCases) {
          return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
        }
        const body = await readClonedJsonBody(c.req.raw);
        const email = typeof body?.email === "string" ? body.email : "";
        const headerToken = c.req.header("x-prood-invite-token")?.trim() ?? "";
        const bodyToken =
          typeof body?.inviteToken === "string" ? body.inviteToken.trim() : "";
        const inviteToken = headerToken || bodyToken;
        const decision = await workUseCases.checkSignUpAllowed({
          email,
          ...(inviteToken ? { inviteToken } : {}),
        });
        if (!decision.allowed) {
          await recordAuthFailure(path, "SIGNUP_RESTRICTED");
          return c.json(
            errorBody("FORBIDDEN", "error.signupRestricted"),
            403,
          );
        }
        if (inviteToken && deps.auditBackpressure) {
          const blocked = await deps.auditBackpressure.assertAllowed(
            "workspace.invitation.accept",
          );
          if (blocked) {
            return sendWorkResult(c, blocked);
          }
        }
        const res = await auth.handler(c.req.raw);
        if (res.ok && inviteToken) {
          interface SignUpPayload {
            user?: {
              id?: unknown;
              email?: unknown;
              name?: unknown;
              emailVerified?: unknown;
            };
            session?: { id?: unknown; expiresAt?: unknown };
          }
          let payload: SignUpPayload | null = null;
          try {
            payload = (await res.clone().json()) as SignUpPayload;
          } catch {
            payload = null;
          }
          const authSubject = payload?.user?.id;
          const signUpEmail = payload?.user?.email;
          if (
            typeof authSubject === "string" &&
            typeof signUpEmail === "string"
          ) {
            const consumed = await workUseCases.completeInvitedSignUp({
              authProvider: "better-auth",
              authSubject,
              email: signUpEmail,
              emailVerified: Boolean(payload?.user?.emailVerified),
              name:
                typeof payload?.user?.name === "string"
                  ? payload.user.name
                  : signUpEmail,
              inviteToken,
            });
            if (!consumed.ok) {
              await auth.deleteCredentialUser?.(authSubject).catch(() => undefined);
              if (
                consumed.status === 503 &&
                consumed.code === "AUDIT_BACKPRESSURE"
              ) {
                return sendWorkResult(c, consumed);
              }
              await recordAuthFailure(path, "SIGNUP_RESTRICTED");
              return c.json(
                errorBody("FORBIDDEN", "error.signupRestricted"),
                403,
              );
            }
          }
        }
        return res;
      }

      const res = await auth.handler(c.req.raw);
      if (method === "POST" && path === "/api/auth/sign-in/email" && res.ok) {
        if (workUseCases && deps.uow) {
          let payload: { user?: { id?: unknown; email?: unknown } } | null = null;
          try {
            payload = (await res.clone().json()) as {
              user?: { id?: unknown; email?: unknown };
            };
          } catch {
            payload = null;
          }
          const authSubject =
            typeof payload?.user?.id === "string" ? payload.user.id : "";
          const signInEmail =
            typeof payload?.user?.email === "string" ? payload.user.email : "";
          if (authSubject || signInEmail) {
            const disabledTarget = await deps.uow.run(async (repos) => {
              const user =
                (authSubject
                  ? await repos.users.findByAuthIdentity(
                      "better-auth",
                      authSubject,
                    )
                  : null) ??
                (signInEmail ? await repos.users.findByEmail(signInEmail) : null);
              if (!user || user.disabledAt == null) {
                return null;
              }
              const identities = await repos.users.listAuthIdentitiesForUser(
                user.id,
              );
              const allIdentities =
                authSubject &&
                !identities.some((id) => id.authSubject === authSubject)
                  ? [
                      ...identities,
                      {
                        authProvider: "better-auth",
                        authSubject,
                        userId: user.id,
                        createdAt: user.createdAt,
                      },
                    ]
                  : identities;
              return {
                userId: user.id,
                email: user.email,
                identities: allIdentities,
              };
            });
            if (disabledTarget) {
              await auth
                .revokeUserSessions?.(disabledTarget)
                .catch(() => undefined);
              await recordAuthFailure(path, "USER_DISABLED");
              return c.json(errorBody("FORBIDDEN", "error.userDisabled"), 403);
            }
          }
        }
      }
      if (
        path.startsWith("/api/auth/sign-in/") &&
        res.status >= 400 &&
        res.status < 500
      ) {
        await recordAuthFailure(path, "AUTH_SIGN_IN_FAILED", `HTTP_${res.status}`);
      }
      if (path === "/api/auth/oauth2/register" && res.status === 429) {
        await recordAuthFailure(path, "DCR_LIMIT_EXCEEDED", "HTTP_429");
      }
      return res;
    });

    const requireSession = createSessionMiddleware(auth, recordAuthFailure);
    const requireSessionWithCore = createSessionMiddleware(
      auth,
      recordAuthFailure,
      { requireCoreDeps: true, hasCoreDeps },
    );
    const resolveActorOrRespond = createActorResolver(
      identityUseCases,
      recordAuthFailure,
    );

    api.get("/api/v1/me", requireSession, async (c) => {
      if (!identityUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      try {
        const profile = await identityUseCases.getCurrentUserProfile(
          c.get("session"),
        );
        let response = profile;
        if (workUseCases) {
          const actorResult = await resolveActorOrRespond(c, c.get("session"));
          if (actorResult.ok) {
            const preferences = await workUseCases.getUserUiPreferences(
              actorResult.actor,
            );
            if (preferences.ok) {
              response = {
                ...profile,
                preferences: preferences.data.preferences,
              };
            }
          }
        }
        return c.json({ ...response, replayPolicy: await replayPolicy() }, 200);
      } catch (error) {
        if (isUserDisabledError(error)) {
          await recordAuthFailure(c.req.path, "USER_DISABLED");
          return c.json(errorBody("UNAUTHORIZED", "error.userDisabled"), 401);
        }
        if (isEmailVerificationRequiredError(error)) {
          await recordAuthFailure(c.req.path, "EMAIL_VERIFICATION_REQUIRED");
          return c.json(
            errorBody("FORBIDDEN", "error.emailVerificationRequired"),
            403,
          );
        }
        if (isIdentityConflictError(error)) {
          await recordAuthFailure(c.req.path, "IDENTITY_CONFLICT");
          return c.json(
            errorBody("FORBIDDEN", "error.identityConflict"),
            403,
          );
        }
        throw error;
      }
    });

    api.get(
      "/api/v1/workspaces/:workspaceId/membership",
      requireSession,
      async (c) => {
        if (!identityUseCases) {
          return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
        }
        const workspaceId = c.req.param("workspaceId");
        if (!isValidEntityId("wks", workspaceId)) {
          return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
        }
        try {
          const result = await identityUseCases.getWorkspaceMembershipForUser(
            c.get("session"),
            workspaceId,
          );
          if (!result) {
            return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
          }
          return c.json(result, 200);
        } catch (error) {
          if (isUserDisabledError(error)) {
            await recordAuthFailure(c.req.path, "USER_DISABLED");
            return c.json(errorBody("UNAUTHORIZED", "error.userDisabled"), 401);
          }
          if (isEmailVerificationRequiredError(error)) {
            await recordAuthFailure(c.req.path, "EMAIL_VERIFICATION_REQUIRED");
            return c.json(
              errorBody("FORBIDDEN", "error.emailVerificationRequired"),
              403,
            );
          }
          if (isIdentityConflictError(error)) {
            await recordAuthFailure(c.req.path, "IDENTITY_CONFLICT");
            return c.json(
              errorBody("FORBIDDEN", "error.identityConflict"),
              403,
            );
          }
          throw error;
        }
      },
    );

    const resolvedRateLimitOpts: RouteRateLimitOptions | false | undefined =
      deps.routeRateLimit === false
        ? false
        : {
            ...deps.routeRateLimit,
            ...(deps.routeRateLimit?.now
              ? {}
              : deps.clock
                ? { now: () => deps.clock!.now().getTime() }
                : {}),
          };

    registerAutomationRoutes(api, {
      workUseCases,
      operatorConsole: deps.operatorConsole,
      requireSessionWithCore,
      resolveActorOrRespond,
      rateLimit: createRouteRateLimiter("automation", resolvedRateLimitOpts),
    });

    registerScheduleRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
      rateLimit: createRouteRateLimiter("schedules", resolvedRateLimitOpts),
    });

    registerNotificationRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
      rateLimit: createRouteRateLimiter("notifications", resolvedRateLimitOpts),
    });

    registerAiRoutes(api, {
      aiUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerRulePublicationRoutes(api, {
      rulePublicationUseCases,
      identityUseCases,
      recordAuthFailure,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerWorkRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
      bulkRateLimit: createRouteRateLimiter(
        "work-bulk",
        resolvedRateLimitOpts === false
          ? false
          : {
              ...resolvedRateLimitOpts,
              maxRequests:
                resolvedRateLimitOpts?.maxRequests !== undefined
                  ? resolvedRateLimitOpts.maxRequests
                  : 60,
            },
      ),
      sectionRateLimit: createRouteRateLimiter(
        "work-sections",
        resolvedRateLimitOpts,
      ),
    });

    const reactionsRateLimit = createRouteRateLimiter(
      "reactions",
      resolvedRateLimitOpts,
    );

    registerCollaborationRoutes(api, {
      timelineHistory: deps.timelineHistory,
      workUseCases,
      workflowApprovalUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
      reactionsRateLimit,
    });

    registerMessageRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
      reactionsRateLimit,
    });

    registerUiPreferencesRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerProfileRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerDashboardRoutes(api, {
      dashboardUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerPortfolioRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerDevFlowRoutes(api, {
      workUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerGithubWebhookReceiverRoute(app, {
      workUseCases,
      rateLimit: resolvedRateLimitOpts,
    });

    registerNoteRoutes(api, {
      knowledgeUseCases,
      ...(deps.noteMaxBytes !== undefined
        ? { noteMaxBytes: deps.noteMaxBytes }
        : {}),
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerAttachmentRoutes(api, {
      attachmentUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerAuditRoutes(api, {
      auditUseCases,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    registerRealtimeRoutes(api, {
      auth,
      realtimeUseCases,
      realtimeHub: deps.realtimeHub,
      realtime: deps.realtime,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    if (deps.workerService) registerWorkerAdmin(api, deps.workerService, requireSessionWithCore, resolveActorOrRespond,
      deps.auditBackpressure?.policy.retryAfterSeconds);
    registerAdminRoutes(api, {
      workUseCases,
      identityUseCases,
      auth,
      clock: deps.clock,
      ...(deps.auditBackpressure
        ? { auditBackpressure: deps.auditBackpressure }
        : {}),
      authProfile,
      recordAuthFailure,
      requireSessionWithCore,
      resolveActorOrRespond,
    });

    app.route("/", api);
  }

  return app;
}
