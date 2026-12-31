import { isValidEntityId } from "@prood/domain";
import type { Context, Hono } from "hono";
import type { createWorkUseCases } from "@prood/application";
import { hasJsonContentType, readBoundedRawBytes } from "../middleware.js";

const errors = { 400: "INVALID_FIELD", 401: "INVALID_TOKEN", 403: "FORBIDDEN", 404: "NOT_FOUND",
  409: "IDEMPOTENCY_CONFLICT", 429: "RATE_LIMITED", 503: "TEMPORARILY_UNAVAILABLE" } as const;

function failure(c: Context, status: keyof typeof errors, field?: string, code: string = errors[status]) {
  if (status === 401) c.header("WWW-Authenticate", "Bearer");
  return c.json({ code, ...(field !== undefined ? { field } : {}), traceId: c.res.headers.get("x-correlation-id") }, status);
}

function bearer(c: Context) {
  return /^Bearer (pat_[a-f0-9]{64})$/i.exec(c.req.header("authorization") ?? "")?.[1];
}

async function readBody(c: Context) {
  if (!hasJsonContentType(c)) return null;
  const raw = await readBoundedRawBytes(c, 32768);
  if (!raw.ok) return null;
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes)) as unknown; }
  catch { return null; }
}

export function integrationRoutes(app: Hono, work: ReturnType<typeof createWorkUseCases>, base: string) {
  function url(workspace: string, project: string, task: string) {
    const link = new URL(base);
    link.search = new URLSearchParams({ workspace, project, task }).toString();
    return link.href;
  }
  const read = async (c: Context) => {
    c.header("Cache-Control", "no-store");
    try {
      const token = bearer(c);
      if (!token) return failure(c, 401);
      const id = c.req.param("id");
      const query = new URL(c.req.url).searchParams;
      for (const name of query.keys()) {
        if (id || !["recordType", "recordId", "after", "changedSince"].includes(name)) return failure(c, 400, name, "UNKNOWN_FIELD");
        if (query.getAll(name).length !== 1) return failure(c, 400, name);
      }
      const recordType = query.get("recordType") ?? "";
      const recordId = query.get("recordId") ?? "";
      const after = query.get("after") ?? "";
      if (id && !isValidEntityId("tsk", id)) return failure(c, 404);
      const changedSince = query.get("changedSince");
      if (changedSince !== null && (query.has("recordId") || query.has("recordType") ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(changedSince) ||
          !Number.isFinite(Date.parse(changedSince)) || new Date(changedSince).toISOString() !== changedSince)) {
        return failure(c, 400, "changedSince");
      }
      if (!id && !changedSince && !/^[a-z][a-z0-9_]{0,63}$/.test(recordType)) return failure(c, 400, "recordType");
      if (!id && !changedSince && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(recordId)) return failure(c, 400, "recordId");
      if (query.has("after") && !isValidEntityId("tsk", after)) return failure(c, 400, "after");
      const result = await work.readIntegrationTasks(token, id ? { id } : changedSince ? { changedSince, after } : { recordType, recordId, after });
      if (result.status === 429) c.header("Retry-After", result.headers["Retry-After"]);
      if (result.status !== 200) return failure(c, result.status);
      if (changedSince) return c.json({ items: result.items.map(({ id, version }) => ({ id, version })), next: result.next });
      const items = result.items.map(({ projectId, ...item }) =>
        ({ ...item, url: url(result.workspaceId, projectId, item.id) }));
      return c.json(id ? items[0]! : { items, next: result.next });
    } catch { return failure(c, 503); }
  };
  app.get("/api/integrations/v1/tasks", read);
  app.get("/api/integrations/v1/tasks/:id", read);
  app.post("/api/integrations/v1/tasks/:id/source-state", async c => {
    c.header("Cache-Control", "no-store");
    try {
      const token = bearer(c);
      if (!token) return failure(c, 401);
      const id = c.req.param("id");
      if (!isValidEntityId("tsk", id)) return failure(c, 404);
      for (const name of new URL(c.req.url).searchParams.keys()) return failure(c, 400, name, "UNKNOWN_FIELD");
      const body = await readBody(c);
      if (!body || typeof body !== "object" || Array.isArray(body)) return failure(c, 400, "body");
      const extra = Object.keys(body).find(key =>
        !["recordType", "recordId", "purpose", "sourceVersion", "sourceState"].includes(key));
      if (extra !== undefined) return failure(c, 400, extra, "UNKNOWN_FIELD");
      const { recordType, recordId, purpose, sourceVersion, sourceState } = body as Record<string, unknown>;
      if (typeof recordType !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(recordType)) return failure(c, 400, "recordType");
      if (typeof recordId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(recordId)) return failure(c, 400, "recordId");
      if (typeof purpose !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(purpose)) return failure(c, 400, "purpose");
      if (typeof sourceVersion !== "number" || !Number.isInteger(sourceVersion) || sourceVersion < 1
        || sourceVersion > 2147483647) return failure(c, 400, "sourceVersion");
      if (sourceState !== "resolved" && sourceState !== "deleted") return failure(c, 400, "sourceState");
      const result = await work.notifyIntegrationSource(token, id, { recordType, recordId, purpose }, sourceVersion, sourceState);
      if (result.status === 429) c.header("Retry-After", result.headers["Retry-After"]);
      if (result.status === 409) return failure(c, 409, "sourceVersion", "VERSION_CONFLICT");
      if (result.status !== 200) return failure(c, result.status);
      return c.json({ accepted: true });
    } catch { return failure(c, 503); }
  });
  app.post("/api/integrations/v1/tasks", async c => {
    c.header("Cache-Control", "no-store");
    try {
      const token = bearer(c);
      if (!token) return failure(c, 401);
      for (const name of new URL(c.req.url).searchParams.keys()) return failure(c, 400, name, "UNKNOWN_FIELD");
      const result = await work.createIntegrationTask(token, await readBody(c), c.req.header("idempotency-key"));
      if (result.status === 429) c.header("Retry-After", result.headers["Retry-After"]);
      if (result.status === 400) return "field" in result
        ? failure(c, 400, result.field, result.code) : failure(c, 400, "source.url");
      if (result.status === 409 && "code" in result && result.code === "REPLAY_EXPIRED")
        return failure(c, 409, undefined, result.code);
      if (result.status !== 200) return failure(c, result.status);
      return c.json({ ...result.data, url: url(result.workspaceId, result.projectId, result.data.id) });
    } catch { return failure(c, 503); }
  });
}
