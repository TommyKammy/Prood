import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { parseTokenRequest } from "../business-app-token.js";
import { parseJsonBody, type AppEnv, type createActorResolver } from "../middleware.js";

type Actor = { workspaceId: string; userId: string };
type Trace = { runId?: string; traceparent?: string };
type Update = Actor & { workerId: string; expectedVersion: number };

// Keep DB types and host-only emergency controls outside the HTTP adapter.
export interface WorkerService {
  list(input: Actor): Promise<object>;
  register(input: Actor & { displayName: string; ownerId: string; backupId: string | null;
    expiresAt: string; duties: { name: string; origins: string[] }[] }): Promise<object>;
  grant(input: Actor & { dutyId: string; projectId: string; operations: string[]; expectedVersion: number }): Promise<unknown>;
  extend(input: Update & { ownerId: string; expiresAt: string }): Promise<unknown>;
  restart(input: Update): Promise<unknown>;
  stop(input: Actor & { workerIds: string[]; reason: string }): Promise<unknown>;
  reject(input: Trace & { token?: string; code: string }): Promise<unknown>;
  exchange(input: Trace & { credential: string }): Promise<{ accessToken: string; expiresAt: string }>;
  authorize(input: { token: string; operation: "list"; projectId: string; runId: string; traceparent?: string }): Promise<unknown>;
}

function trace(c: Context): Trace {
  return { runId: c.req.header("x-worker-run-id"), traceparent: c.req.header("traceparent") };
}

function failure(c: Context, error: unknown, retryAfterSeconds: number) {
  const known = error instanceof Error && error.name === "WorkerError" &&
    "status" in error && typeof error.status === "number" &&
    "code" in error && typeof error.code === "string" ? error : null;
  const status = known ? Number(known.status) : 503;
  if (known?.code === "AUDIT_BACKPRESSURE") c.header("Retry-After", String(retryAfterSeconds));
  return c.json({ code: known?.code ?? "WORKER_UNAVAILABLE", retryable: status === 429 || status >= 500 },
    status as ContentfulStatusCode);
}

export function registerWorkerBoundary(app: Hono, service: WorkerService | undefined, https: boolean, retryAfterSeconds = 30) {
  // Run before any session, MCP or integration handler, including on hosts without worker support.
  app.use("*", async (c, next) => {
    const worker = c.req.path.startsWith("/api/worker/");
    const auth = c.req.header("authorization") ?? "";
    const token = /^Bearer (pwt_[a-f0-9]{64})$/i.exec(auth)?.[1];
    const mixed = c.req.header("cookie") !== undefined || c.req.header("origin") !== undefined ||
      c.req.header("sec-fetch-site") !== undefined || c.req.url.includes("?");
    if (!worker && !/(?:^|[,\s])(?:pwt_|pwc_)/i.test(auth)) return next();
    c.header("Cache-Control", "no-store");
    const exchange = c.req.path === "/api/worker/oauth/token" && c.req.method === "POST";
    if (worker && service && https && !mixed && (exchange || token)) return next();
    try {
      await service?.reject({ ...trace(c), ...(token ? { token } : {}), code: "INVALID_WORKER_AUTH" });
    } catch (error) { return failure(c, error, retryAfterSeconds); }
    return c.json({ code: "INVALID_WORKER_AUTH", retryable: false }, 401);
  });
  if (!service || !https) return;
  app.post("/api/worker/oauth/token", async c => {
    try {
      const input = await parseTokenRequest(c.req.raw, "worker");
      if ("error" in input) {
        await service.reject({ ...trace(c), code: "INVALID_WORKER_AUTH" });
        return c.json({ code: "INVALID_WORKER_AUTH", retryable: false }, 401);
      }
      const result = await service.exchange({ ...trace(c), credential: input.secret });
      return c.json({ access_token: result.accessToken, token_type: "Bearer", expires_at: result.expiresAt });
    } catch (error) { return failure(c, error, retryAfterSeconds); }
  });
  app.get("/api/worker/v1/projects/:projectId/access", async c => {
    try {
      const traceparent = c.req.header("traceparent");
      await service.authorize({
        token: c.req.header("authorization")!.slice(7),
        operation: "list", projectId: c.req.param("projectId"),
        runId: c.req.header("x-worker-run-id") ?? "",
        ...(traceparent ? { traceparent } : {}),
      });
      return c.json({ allowed: true });
    } catch (error) { return failure(c, error, retryAfterSeconds); }
  });
}

export function registerWorkerAdmin(app: Hono<AppEnv>, service: WorkerService,
  session: MiddlewareHandler<AppEnv>, resolve: ReturnType<typeof createActorResolver>, retryAfterSeconds = 30) {
  app.get("/api/v1/workspaces/:workspaceId/workers", session, async c => {
    c.header("Cache-Control", "no-store");
    const actor = await resolve(c, c.get("session"));
    if (!actor.ok) return actor.response;
    try {
      return c.json(await service.list({ workspaceId: c.req.param("workspaceId"), userId: actor.actor.userId! }));
    } catch (error) { return failure(c, error, retryAfterSeconds); }
  });
  for (const action of ["register", "grant", "extend", "stop", "restart"] as const) {
    app.post(`/api/v1/workspaces/:workspaceId/workers/${action}`, session, async c => {
      c.header("Cache-Control", "no-store");
      const actor = await resolve(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const base = { workspaceId: c.req.param("workspaceId"), userId: actor.actor.userId! };
      const input = await (() => {
        switch (action) {
          case "register": return parseJsonBody(c, ["displayName", "ownerId", "backupId", "expiresAt", "duties"], 65536);
          case "grant": return parseJsonBody(c, ["dutyId", "projectId", "operations", "expectedVersion"], 65536);
          case "extend": return parseJsonBody(c, ["workerId", "ownerId", "expiresAt", "expectedVersion"], 65536);
          case "stop": return parseJsonBody(c, ["workerIds", "reason"], 65536);
          case "restart": return parseJsonBody(c, ["workerId", "expectedVersion"], 65536);
        }
      })();
      const invalid = () => c.json({ code: "INVALID_INPUT", retryable: false }, 400);
      if (!input) return invalid();
      const { workerId, ownerId, expiresAt, workerIds, reason, dutyId, projectId, operations,
        expectedVersion, displayName, backupId = null, duties } = input;
      const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
      try {
        if (action === "register") {
          if (typeof displayName !== "string" || typeof ownerId !== "string" || typeof expiresAt !== "string" ||
            !(backupId === null || typeof backupId === "string") || !Array.isArray(duties) ||
            !duties.every(d => d && typeof d.name === "string" && strings(d.origins) &&
              Object.keys(d).every(k => k === "name" || k === "origins"))) return invalid();
          return c.json(await service.register({ ...base, displayName, ownerId, expiresAt, backupId, duties }), 201);
        }
        if (action === "stop") {
          if (!strings(workerIds) || typeof reason !== "string") return invalid();
          await service.stop({ ...base, workerIds, reason });
        } else {
          if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) return invalid();
          if (action === "grant") {
            if (typeof dutyId !== "string" || typeof projectId !== "string" || !strings(operations)) return invalid();
            await service.grant({ ...base, dutyId, projectId, operations, expectedVersion });
          } else {
            if (typeof workerId !== "string") return invalid();
            if (action === "extend") {
              if (typeof expiresAt !== "string" || typeof ownerId !== "string") return invalid();
              await service.extend({ ...base, workerId, ownerId, expiresAt, expectedVersion });
            } else await service.restart({ ...base, workerId, expectedVersion });
          }
        }
        return c.json({ ok: true });
      } catch (error) { return failure(c, error, retryAfterSeconds); }
    });
  }
}
