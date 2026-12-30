import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { parseTokenRequest } from "../business-app-token.js";
import { checkInputFields, UnknownInputFields, parseJsonBody, type AppEnv, type createActorResolver } from "../middleware.js";

type Actor = { workspaceId: string; userId: string };
type Trace = { runId?: string; traceparent?: string };
type Update = Actor & { workerId: string; expectedVersion: number };

// Keep DB types and host-only emergency controls outside the HTTP adapter.
type JobAuth = Trace & { token: string; runId: string };
export interface WorkerService {
  inbox(input: Actor & { projectId: string }): Promise<object>;
  results(input: Actor & { taskId: string }): Promise<object>;
  manageJob(
    input: Actor & {
      taskId: string;
      action: "assign" | "answer" | "takeBack" | "sendBack";
      reason?: string;
      dutyId?: string;
      assignmentId?: string;
      claimId?: string;
      answer?: string;
      expectedVersion?: number;
    },
  ): Promise<object>;
  listJobs(input: JobAuth & { limit?: number; state?: string; cursor?: string }): Promise<object>;
  job(
    input: JobAuth & {
      operation: string;
      taskId?: string;
      assignmentId?: string;
      key: string;
      claimId?: string;
      reason?: string;
      reviewAt?: string;
      confirmedVersion?: number;
      confirmedInputHash?: string;
      verifyDraft?: boolean;
      result?: Record<string, unknown>;
    },
  ): Promise<object>;
  audit(input: Actor & { cursor?: string; limit?: number }): Promise<object>;
  list(input: Actor): Promise<object>;
  register(
    input: Actor & {
      displayName: string;
      ownerId: string;
      backupId: string | null;
      expiresAt: string;
      duties: { name: string; origins: string[] }[];
    },
  ): Promise<object>;
  grant(
    input: Actor & { dutyId: string; projectId: string; operations: string[]; expectedVersion: number },
  ): Promise<unknown>;
  extend(input: Update & { ownerId: string; expiresAt: string }): Promise<unknown>;
  restart(input: Update): Promise<unknown>;
  stop(input: Actor & { workerIds: string[]; all?: boolean; reason: string }): Promise<unknown>;
  reject(input: Trace & { token?: string; code: string }): Promise<boolean>;
  exchange(input: Trace & { credential: string }): Promise<{ accessToken: string; expiresAt: string }>;
  authorize(input: {
    token: string;
    operation: "list";
    projectId: string;
    runId: string;
    traceparent?: string;
  }): Promise<unknown>;
}

function trace(c: Context): Trace {
  return { runId: c.req.header("x-worker-run-id"), traceparent: c.req.header("traceparent") };
}

function failure(c: Context, error: unknown, retryAfterSeconds: number) {
  const known =
    error instanceof Error &&
    error.name === "WorkerError" &&
    "status" in error &&
    typeof error.status === "number" &&
    "code" in error &&
    typeof error.code === "string"
      ? error
      : null;
  const status = known ? Number(known.status) : 503;
  if (status === 429 && known && "retryAfter" in known) c.header("Retry-After", String(known.retryAfter));
  if (known?.code === "AUDIT_BACKPRESSURE") c.header("Retry-After", String(retryAfterSeconds));
  return c.json(
    { code: known?.code ?? "WORKER_UNAVAILABLE", retryable: status === 429 || status >= 500 },
    status as ContentfulStatusCode,
  );
}

export function registerWorkerBoundary(
  app: Hono,
  service: WorkerService | undefined,
  https: boolean,
  retryAfterSeconds = 30,
  gateway?: () => import("@prood/application").AiUseCases | null,
) {
  // Run before any session, MCP or integration handler, including on hosts without worker support.
  app.use("*", async (c, next) => {
    const worker = c.req.path.startsWith("/api/worker/");
    const auth = c.req.header("authorization") ?? "";
    const token = /^Bearer (pwt_[a-f0-9]{64})$/i.exec(auth)?.[1];
    const taskMutation = c.req.method === "POST" &&
      /^\/api\/worker\/v1\/tasks\/[^/]+\/(claim|draft|renew|wait|resume|result|release)$/.test(c.req.path);
    const mixed =
      c.req.header("cookie") !== undefined ||
      c.req.header("origin") !== undefined ||
      c.req.header("sec-fetch-site") !== undefined ||
      (c.req.url.includes("?") && !taskMutation && !(c.req.method === "GET" && c.req.path === "/api/worker/v1/tasks"));
    if (!worker && !/(?:^|[,\s])(?:pwt_|pwc_)/i.test(auth)) return next();
    c.header("Cache-Control", "no-store");
    const exchange = c.req.path === "/api/worker/oauth/token" && c.req.method === "POST";
    if (worker && service && https && !mixed && (exchange || token)) return next();
    try {
      await service?.reject({ ...trace(c), ...(token ? { token } : {}), code: "INVALID_WORKER_AUTH" });
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
    return c.json({ code: "INVALID_WORKER_AUTH", retryable: false }, 401);
  });
  if (!service || !https) return;
  const auth = (c: Context) => ({
    ...trace(c),
    token: c.req.header("authorization")!.slice(7),
    runId: c.req.header("x-worker-run-id") ?? "",
  });
  async function invalid(c: Context, fields?: string[]) {
    try {
      const identified = await service!.reject({ ...auth(c), code: "INVALID_INPUT" });
      if (!identified) return c.json({ code: "INVALID_WORKER_AUTH", retryable: false }, 401);
      return c.json({ code: "INVALID_INPUT", retryable: false, ...(fields && { fields }) }, 400);
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  }
  app.get("/api/worker/v1/tasks", async (c) => {
    try {
      const q = new URL(c.req.url).searchParams;
      for (const key of q.keys()) {
        if (!["limit", "cursor", "state"].includes(key) || q.getAll(key).length !== 1 || !q.get(key))
          return await invalid(c);
      }
      if (q.has("limit") && !/^[1-9][0-9]*$/.test(q.get("limit")!)) return await invalid(c);
      return c.json(
        await service.listJobs({
          ...auth(c),
          state: q.get("state") ?? undefined,
          cursor: q.get("cursor") ?? undefined,
          limit: q.has("limit") ? Number(q.get("limit")) : undefined,
        }),
      );
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  app.get("/api/worker/v1/operations/:key", async (c) => {
    try {
      return c.json(await service.job({ ...auth(c), operation: "operations", key: c.req.param("key") }));
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  for (const operation of ["claim", "draft", "renew", "wait", "resume", "result", "release"] as const) {
    app.post(`/api/worker/v1/tasks/:id/${operation}`, async (c) => {
      try {
        const query = new URL(c.req.url).searchParams;
        if (query.size) return await invalid(c, [...new Set(query.keys())]);
        const input = await (() => {
          switch (operation) {
            case "claim":
              return parseJsonBody(c, ["assignmentId"], 8192);
            case "renew":
              return parseJsonBody(c, ["assignmentId", "claimId", "confirmedVersion", "confirmedInputHash"], 8192);
            case "draft":
            case "resume":
              return parseJsonBody(c, ["assignmentId", "claimId"], 8192);
            case "wait":
              return parseJsonBody(c, ["assignmentId", "claimId", "reason", "reviewAt"], 8192);
            case "release":
              return parseJsonBody(c, ["assignmentId", "claimId", "reason"], 8192);
            case "result":
              return parseJsonBody(c, ["assignmentId", "claimId", "summary", "baseVersion", "links", "artifacts"], 65536);
          }
        })();
        if (
          !input ||
          typeof input.assignmentId !== "string" ||
          (operation === "claim" ? input.claimId !== undefined : typeof input.claimId !== "string") ||
          (operation === "wait" || operation === "release"
            ? typeof input.reason !== "string"
            : input.reason !== undefined) ||
          (operation === "wait" ? typeof input.reviewAt !== "string" : input.reviewAt !== undefined)
        )
          return await invalid(c);
        if (operation === "draft") {
          const ai = gateway?.();
          if (!ai) return c.json({ code: "GATEWAY_DISABLED", retryable: false }, 503);
          const job = {
            ...auth(c),
            operation,
            taskId: c.req.param("id"),
            key: c.req.header("idempotency-key") ?? "",
            assignmentId: input.assignmentId,
            claimId: input.claimId as string,
          };
          type Source = {
            workspaceId: import("@prood/domain").WorkspaceId;
            ownerId: import("@prood/domain").UserId;
            projectId: import("@prood/domain").ProjectId;
            taskId: string;
            prompt: string;
          };
          const source = (await service.job(job)) as Source;
          const verify = async () => {
            const live = (await service.job({ ...job, verifyDraft: true })) as Source;
            if (
              live.ownerId !== source.ownerId ||
              live.prompt !== source.prompt ||
              live.projectId !== source.projectId
            )
              throw new Error("Draft authorization changed");
          };
          const result = await ai.directGeneration(
            { userId: source.ownerId, actorType: "agent", channel: "api" },
            source.workspaceId,
            { projectId: source.projectId, taskId: source.taskId, prompt: source.prompt, verify },
          );
          if (!result.ok) {
            if (result.status === 422 && result.details?.draftRejected === true) {
              await verify();
              return c.json({ code: "DRAFT_REJECTED", retryable: false }, 422);
            }
            return c.json({ code: "DRAFT_UNAVAILABLE", retryable: false }, result.status);
          }
          await verify();
          return c.json({ summary: result.data.summary });
        }
        return c.json(
          await service.job({
            ...auth(c),
            operation,
            confirmedVersion: input.confirmedVersion as number | undefined,
            confirmedInputHash: input.confirmedInputHash as string | undefined,
            result: operation === "result" ? input : undefined,
            taskId: c.req.param("id"),
            key: c.req.header("idempotency-key") ?? "",
            assignmentId: input.assignmentId,
            claimId: input.claimId as string | undefined,
            reason: input.reason as string | undefined,
            reviewAt: input.reviewAt as string | undefined,
          }),
        );
      } catch (error) {
        if (error instanceof UnknownInputFields) return invalid(c, error.fields);
        return failure(c, error, retryAfterSeconds);
      }
    });
  }
  app.post("/api/worker/oauth/token", async (c) => {
    try {
      const input = await parseTokenRequest(c.req.raw, "worker");
      if ("error" in input) {
        await service.reject({ ...trace(c), code: "INVALID_WORKER_AUTH" });
        return c.json({ code: "INVALID_WORKER_AUTH", retryable: false }, 401);
      }
      const result = await service.exchange({ ...trace(c), credential: input.secret });
      return c.json({ access_token: result.accessToken, token_type: "Bearer", expires_at: result.expiresAt });
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  app.get("/api/worker/v1/projects/:projectId/access", async (c) => {
    try {
      const traceparent = c.req.header("traceparent");
      await service.authorize({
        token: c.req.header("authorization")!.slice(7),
        operation: "list",
        projectId: c.req.param("projectId"),
        runId: c.req.header("x-worker-run-id") ?? "",
        ...(traceparent ? { traceparent } : {}),
      });
      return c.json({ allowed: true });
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
}

export function registerWorkerAdmin(
  app: Hono<AppEnv>,
  service: WorkerService,
  session: MiddlewareHandler<AppEnv>,
  resolve: ReturnType<typeof createActorResolver>,
  retryAfterSeconds = 30,
) {
  app.get("/api/v1/workspaces/:workspaceId/projects/:id/worker-inbox", session, async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await resolve(c, c.get("session"));
    if (!actor.ok) return actor.response;
    try {
      return c.json(
        await service.inbox({
          workspaceId: c.req.param("workspaceId"),
          userId: actor.actor.userId!,
          projectId: c.req.param("id"),
        }),
      );
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  app.get("/api/v1/workspaces/:workspaceId/tasks/:id/worker", session, async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await resolve(c, c.get("session"));
    if (!actor.ok) return actor.response;
    try {
      return c.json(
        await service.results({
          workspaceId: c.req.param("workspaceId"),
          userId: actor.actor.userId!,
          taskId: c.req.param("id"),
        }),
      );
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  app.post("/api/v1/workspaces/:workspaceId/tasks/:id/worker", session, async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await resolve(c, c.get("session"));
    if (!actor.ok) return actor.response;
    const input = await parseJsonBody(
      c,
      ["action", "assignmentId", "dutyId", "expectedVersion", "answer", "claimId", "reason"],
      16384,
    );
    const invalid = () => c.json({ code: "INVALID_INPUT", retryable: false }, 400);
    if (!input) return invalid();
    const { action, assignmentId, dutyId, expectedVersion, answer, claimId } = input;
    const fields = action === "assign" ? ["dutyId", "expectedVersion"]
      : action === "answer" ? ["assignmentId", "claimId", "answer"]
      : action === "sendBack" ? ["assignmentId", "reason"]
      : action === "takeBack" ? ["assignmentId"] : null;
    if (!fields) return invalid();
    checkInputFields(Object.keys(input), ["action", ...fields]);
    const base = {
      workspaceId: c.req.param("workspaceId"),
      userId: actor.actor.userId!,
      taskId: c.req.param("id"),
    };
    try {
      if (
        action === "assign" &&
        typeof dutyId === "string" &&
        typeof expectedVersion === "number" &&
        Number.isSafeInteger(expectedVersion)
      )
        return c.json(await service.manageJob({ ...base, action, dutyId, expectedVersion }));
      if (
        action === "answer" &&
        typeof claimId === "string" &&
        typeof answer === "string" &&
        typeof assignmentId === "string"
      )
        return c.json(await service.manageJob({ ...base, action, answer, assignmentId, claimId }));
      if (action === "sendBack" && typeof assignmentId === "string" && typeof input.reason === "string")
        return c.json(await service.manageJob({ ...base, action, assignmentId, reason: input.reason }));
      if (action === "takeBack" && typeof assignmentId === "string")
        return c.json(await service.manageJob({ ...base, action, assignmentId }));
      return invalid();
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  app.get("/api/v1/workspaces/:workspaceId/workers/audit", session, async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await resolve(c, c.get("session"));
    if (!actor.ok) return actor.response;
    const query = c.req.queries();
    if (
      Object.entries(query).some(([k, v]) => !["limit", "cursor"].includes(k) || v.length !== 1) ||
      (query.limit && !/^[1-9][0-9]{0,2}$/.test(query.limit[0]!))
    )
      return c.json({ code: "INVALID_INPUT", retryable: false }, 400);
    try {
      return c.json(
        await service.audit({
          workspaceId: c.req.param("workspaceId"),
          userId: actor.actor.userId!,
          cursor: c.req.query("cursor"),
          limit: query.limit ? Number(query.limit[0]) : undefined,
        }),
      );
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  app.get("/api/v1/workspaces/:workspaceId/workers", session, async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = await resolve(c, c.get("session"));
    if (!actor.ok) return actor.response;
    try {
      return c.json(await service.list({ workspaceId: c.req.param("workspaceId"), userId: actor.actor.userId! }));
    } catch (error) {
      return failure(c, error, retryAfterSeconds);
    }
  });
  for (const action of ["register", "grant", "extend", "stop", "restart"] as const) {
    app.post(`/api/v1/workspaces/:workspaceId/workers/${action}`, session, async (c) => {
      c.header("Cache-Control", "no-store");
      const actor = await resolve(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const base = { workspaceId: c.req.param("workspaceId"), userId: actor.actor.userId! };
      const input = await (() => {
        switch (action) {
          case "register":
            return parseJsonBody(c, ["displayName", "ownerId", "backupId", "expiresAt", "duties"], 65536);
          case "grant":
            return parseJsonBody(c, ["dutyId", "projectId", "operations", "expectedVersion"], 65536);
          case "extend":
            return parseJsonBody(c, ["workerId", "ownerId", "expiresAt", "expectedVersion"], 65536);
          case "stop":
            return parseJsonBody(c, ["workerIds", "all", "reason"], 65536);
          case "restart":
            return parseJsonBody(c, ["workerId", "expectedVersion"], 65536);
        }
      })();
      const invalid = () => c.json({ code: "INVALID_INPUT", retryable: false }, 400);
      if (!input) return invalid();
      const {
        workerId,
        ownerId,
        expiresAt,
        workerIds,
        reason,
        dutyId,
        projectId,
        operations,
        expectedVersion,
        displayName,
        backupId = null,
        duties,
      } = input;
      const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
      if (action === "register" && Array.isArray(duties)) {
        for (const duty of duties) {
          if (duty && typeof duty === "object" && !Array.isArray(duty)) {
            checkInputFields(Object.keys(duty), ["name", "origins"]);
          }
        }
      }
      try {
        if (action === "register") {
          if (
            typeof displayName !== "string" ||
            typeof ownerId !== "string" ||
            typeof expiresAt !== "string" ||
            !(backupId === null || typeof backupId === "string") ||
            !Array.isArray(duties) ||
            !duties.every(
              (d) =>
                d &&
                typeof d.name === "string" &&
                strings(d.origins),
            )
          )
            return invalid();
          return c.json(
            await service.register({ ...base, displayName, ownerId, expiresAt, backupId, duties }),
            201,
          );
        }
        if (action === "stop") {
          if (typeof reason !== "string") return invalid();
          if (input.all === true && workerIds === undefined) {
            await service.stop({ ...base, workerIds: [], all: true, reason });
          } else if (input.all === undefined && strings(workerIds)) {
            await service.stop({ ...base, workerIds, reason });
          } else return invalid();
        } else {
          if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
            return invalid();
          if (action === "grant") {
            if (typeof dutyId !== "string" || typeof projectId !== "string" || !strings(operations))
              return invalid();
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
      } catch (error) {
        return failure(c, error, retryAfterSeconds);
      }
    });
  }
}
