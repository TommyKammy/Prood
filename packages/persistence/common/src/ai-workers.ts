import { evaluateReplayWindow, REPLAY_WINDOW_MS } from "@prood/domain";
import { hasLegacyGuard, readReplayWindow } from "./replay-policy.js";
import {
  evaluateProjectAuthzInTx,
  resolveActorProjectRole,
  type EvaluateProjectAuthzInput,
} from "@prood/application";
import {
  canReadProject,
  canonicalizeIdempotencyPayload,
  canWriteProjectTasks,
  isValidEntityId,
  isValidIsoTimestamp,
  type UserId,
  type TaskPublicId,
  type ProjectId,
  type WorkspaceId,
} from "@prood/domain";
import { createKyselyRepositories } from "./repositories.js";
import { sql, type Kysely } from "kysely";
import type { KyselyBackedDatabaseClient } from "./migrations.js";
import type { ProodDatabase } from "./schema.js";

const audience = "urn:prood:worker:v1";
const operations = ["list", "claim", "draft", "renew", "wait", "resume", "result", "release", "operations"];
type Tx = Kysely<ProodDatabase>;
type Worker = ProodDatabase["ai_workers"];
type Actor = { workspaceId: string; userId: string };
type Trace = { runId?: string; traceparent?: string };
type Audit = Trace &
  Partial<Actor> & {
    workerId?: string;
    dutyId?: string;
    ownerId?: string;
    projectId?: string;
    taskId?: string;
    cli?: boolean;
    reason?: string;
    workerIds?: string[];
    resources?: string[];
    fields?: string[];
  };
export interface WorkerOptions {
  now?: () => Date;
  checkCapacity?: () => Promise<void>;
  minuteLimit?: number;
  dailyLimit?: number;
  pageLimit?: number;
  evaluator?: EvaluateProjectAuthzInput["evaluator"];
  leaseSeconds?: number;
  reviewDays?: number;
  summaryLimit?: number;
  replayDays?: number;
  registrationDays?: number;
  tokenSeconds?: number;
}

export class WorkerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(code);
    this.name = "WorkerError";
  }
}

function requireCondition(value: unknown, status = 403, code = "WORKER_FORBIDDEN"): asserts value {
  if (!value) throw new WorkerError(status, code);
}

function randomHex(bytes: number) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function digest(secret: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));
}

type Artifact = {
  url: string;
  version: string;
  sha256: string;
  acceptance?: { version: string; acceptedAt: string };
};
function permittedLink(value: unknown, origins: string[]): value is string {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) ||
    /[\s\\\x00-\x1f]/.test(value)
  )
    return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password && origins.includes(url.origin);
}
function validateSubmission(body: Record<string, unknown>, origins: string[], limit: number) {
  const { summary, links = [], artifacts = [] } = body;
  const valid = (value: unknown) => requireCondition(value, 400, "INVALID_RESULT");
  const version = (v: unknown) =>
    typeof v === "string" && v.length <= 128 && v.trim() === v && v.length > 0 && !/[\x00-\x1f]/.test(v);
  requireCondition(
    typeof summary === "string" &&
      summary.trim() &&
      !summary.includes("\0") &&
      Array.from(summary).length <= limit,
    400,
    "INVALID_RESULT",
  );
  requireCondition(
    Array.isArray(links) &&
      links.length <= 10 &&
      links.every((l) => permittedLink(l, origins)) &&
      Array.isArray(artifacts) &&
      artifacts.length <= 10,
    400,
    "INVALID_RESULT",
  );
  for (const a of artifacts as Artifact[]) {
    valid(
      a &&
        Object.keys(a).every((k) => ["url", "version", "sha256", "acceptance"].includes(k)) &&
        permittedLink(a.url, origins) &&
        version(a.version) &&
        typeof a.sha256 === "string" &&
        /^[a-f0-9]{64}$/i.test(a.sha256),
    );
    const v = a.acceptance;
    if (v !== undefined)
      valid(
        v &&
          Object.keys(v).every((k) => ["version", "acceptedAt"].includes(k)) &&
          version(v.version) &&
          typeof v.acceptedAt === "string" &&
          isValidIsoTimestamp(v.acceptedAt),
      );
  }
  return { summary, links, artifacts };
}

function validRun(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
}

function trace(value?: string) {
  return typeof value === "string" && /^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/.test(value)
    ? value
    : "00-" + randomHex(16) + "-" + randomHex(8) + "-00";
}

function label(value: string, max = 128) {
  requireCondition(typeof value === "string" && value.trim() && value.length <= max, 400, "INVALID_INPUT");
  return value.trim();
}

function origin(value: string) {
  const url = URL.canParse(value) ? new URL(value) : null;
  requireCondition(url?.protocol === "https:" && url.origin === value, 400, "INVALID_ORIGIN");
  return url.origin;
}

async function member(tx: Tx, workspace: string, user: string) {
  return tx
    .selectFrom("workspace_memberships as m")
    .innerJoin("users as u", "m.user_id", "u.id")
    .select("m.role")
    .where("m.workspace_id", "=", workspace)
    .where("m.user_id", "=", user)
    .where("u.disabled_at", "is", null)
    .executeTakeFirst();
}

async function responsible(tx: Tx, worker: Worker) {
  if (await member(tx, worker.workspace_id, worker.owner_id)) return worker.owner_id;
  if (worker.backup_owner_id && (await member(tx, worker.workspace_id, worker.backup_owner_id)))
    return worker.backup_owner_id;
  return undefined;
}

async function admin(tx: Tx, actor: Actor) {
  requireCondition((await member(tx, actor.workspaceId, actor.userId))?.role === "admin");
}

// An UPDATE acquires a write lock in both SQLite and PostgreSQL. Always re-read
// credentials and permissions *after* acquiring it, including on token exchange.
async function lock(tx: Tx, id: string, workspaceId?: string) {
  let q = tx
    .updateTable("ai_workers")
    .set({ generation: sql<number>`generation` })
    .where("id", "=", id);
  if (workspaceId !== undefined) q = q.where("workspace_id", "=", workspaceId);
  const worker = await q.returningAll().executeTakeFirst();
  requireCondition(worker, 404, "NOT_FOUND");
  return worker;
}

async function duty(tx: Tx, dutyId: string, workspaceId: string) {
  const row = await tx.selectFrom("worker_duties").select("worker_id").where("id", "=", dutyId).executeTakeFirst();
  requireCondition(row, 404, "NOT_FOUND");
  return lock(tx, row.worker_id, workspaceId);
}

async function returnToHumans(
  tx: Tx,
  worker: Worker,
  reason: string,
  scope?: { dutyId: string; projectId: string },
) {
  const duties = tx.selectFrom("worker_duties").select("id").where("worker_id", "=", worker.id);
  let q = tx
    .updateTable("worker_assignments")
    .where("duty_id", "in", duties)
    .where("state", "in", ["pending", "working", "waiting"]);
  if (scope) q = q.where("duty_id", "=", scope.dutyId).where("project_id", "=", scope.projectId);
  await q
    .set({
      state: "returned",
      claim_id: null,
      expires_at: null,
      review_at: null,
      reason,
      version: sql<number>`version + 1`,
    })
    .execute();
}

async function suspendLocked(tx: Tx, worker: Worker, reason: string) {
  const duties = tx.selectFrom("worker_duties").select("id").where("worker_id", "=", worker.id);
  const credentials = tx.selectFrom("worker_credentials").select("digest").where("duty_id", "in", duties);
  await tx.deleteFrom("worker_tokens").where("credential_digest", "in", credentials).execute();
  await tx.deleteFrom("worker_credentials").where("duty_id", "in", duties).execute();
  await returnToHumans(tx, worker, reason);
  await tx
    .updateTable("ai_workers")
    .set({
      status: "suspended",
      generation: worker.generation + 1,
      version: worker.version + 1,
    })
    .where("id", "=", worker.id)
    .execute();
}

export function createWorkerService(client: KyselyBackedDatabaseClient, options: WorkerOptions = {}) {
  const { driver, runWorkerTransaction: run } = client;
  const { leaseSeconds = 900, reviewDays = 30, replayDays = 30 } = options;
  const {
    now = () => new Date(),
    summaryLimit = 2000,
    minuteLimit = 60,
    dailyLimit = 100,
    registrationDays = 90,
    pageLimit = 50,
    tokenSeconds = 900,
  } = options;
  for (const n of [
    leaseSeconds,
    reviewDays,
    replayDays,
    registrationDays,
    summaryLimit,
    minuteLimit,
    dailyLimit,
    pageLimit,
    tokenSeconds,
  ]) {
    requireCondition(Number.isSafeInteger(n) && n > 0 && n <= 2147483647, 500, "INVALID_WORKER_CONFIG");
  }

  async function record(conn: Kysely<ProodDatabase>, operation: string, context: Audit, error?: WorkerError) {
    const {
      workerId,
      dutyId,
      ownerId,
      runId,
      traceparent,
      userId,
      workspaceId,
      projectId,
      taskId,
      cli,
      reason,
      workerIds,
    } = context;
    const time = now().toISOString();
    // Only authenticated identities may partition the denial counter.
    const subject = userId ? ["user", workspaceId, userId] : workerId ? ["ai_worker", workerId] : null;
    const id = error
      ? await digest(JSON.stringify([time.slice(0, 16), ...(subject ? [...subject, operation, error.code] : [])]))
      : crypto.randomUUID();
    await conn
      .insertInto("worker_audit")
      .values({
        id,
        workspace_id: workspaceId && isValidEntityId("wks", workspaceId) ? workspaceId : null,
        occurred_at: time,
        last_at: time,
        attempts: 1,
        worker_id: workerId ?? null,
        duty_id: dutyId ?? null,
        owner_id: ownerId ?? null,
        operation,
        run_id: validRun(runId) ? runId : null,
        traceparent: trace(traceparent),
        details_json: JSON.stringify({
          actor: userId ? (cli ? "host" : "human") : workerId ? "ai_worker" : "unknown",
          userId,
          workspaceId,
          projectId,
          taskId,
          reason,
          workerIds,
          resources: context.resources,
          fields: context.fields,
          outcome: error ? "denied" : "succeeded",
          code: error?.code,
        }),
      })
      .onConflict((conflict) =>
        conflict.column("id").doUpdateSet({
          attempts: sql<number>`worker_audit.attempts + 1`,
          last_at: sql<string>`CASE WHEN excluded.last_at > worker_audit.last_at THEN excluded.last_at ELSE worker_audit.last_at END`,
          occurred_at: sql<string>`CASE WHEN excluded.occurred_at < worker_audit.occurred_at THEN excluded.occurred_at ELSE worker_audit.occurred_at END`,
          run_id: sql<string>`CASE WHEN excluded.occurred_at < worker_audit.occurred_at THEN excluded.run_id ELSE worker_audit.run_id END`,
        }),
      )
      .execute();
  }

  // Capacity-stop and mixed-session rejections must not be attributed to
  // an untrusted caller-supplied ID. Resolve only an authentic secret.
  async function identify(tx: Tx, secret: string, context: Audit) {
    if (typeof secret !== "string" || !/^pw[tc]_[a-f0-9]{64}$/.test(secret)) return;
    const hash = await digest(secret);
    const activeToken = tx
      .selectFrom("worker_tokens")
      .select("credential_digest")
      .where("digest", "=", hash)
      .where("audience", "=", audience)
      .where("expires_at", ">", now().toISOString());
    const found = await tx
      .selectFrom("worker_credentials as c")
      .innerJoin("worker_duties as d", "d.id", "c.duty_id")
      .innerJoin("ai_workers as w", "d.worker_id", "w.id")
      .selectAll("w")
      .select("c.duty_id")
      .where("c.digest", "=", secret.startsWith("pwt_") ? activeToken : hash)
      .executeTakeFirst();
    if (found) {
      context.workerId = found.id;
      context.workspaceId = found.workspace_id;
      context.dutyId = found.duty_id;
      context.ownerId = await responsible(tx, found);
    }
  }

  // Successful changes and the audit commit together. Ordinary denials are logged
  // after rollback. Runtime denials may need to commit a throttle or revocation.
  async function audited<T>(
    operation: string,
    context: Audit,
    fn: (tx: Tx) => Promise<T>,
    exempt = false,
    secret?: string,
  ) {
    try {
      if (!exempt && options.checkCapacity) {
        try {
          await options.checkCapacity();
        } catch {
          if (secret) await run((tx) => identify(tx, secret, context));
          throw new WorkerError(503, "AUDIT_BACKPRESSURE");
        }
      }
      // Authorize and read results from one snapshot without taking project/task
      // write locks in the opposite order to dependency edits. Keep the audit atomic.
      const initial = { ...context };
      return await run(async (tx) => {
        // Never carry authorization or audit fields from a rolled-back attempt.
        for (const key of Object.keys(context) as (keyof Audit)[]) delete context[key];
        Object.assign(context, initial);
        const result = await fn(tx);
        await record(tx, operation, context, result instanceof WorkerError ? result : undefined);
        return result;
      }, operation === "results");
    } catch (error) {
      if (error instanceof WorkerError) await run(tx => record(tx, operation, context, error));
      throw error;
    }
  }

  async function validate(tx: Tx, context: Audit, worker: Worker) {
    context.workerId = worker.id;
    context.workspaceId = worker.workspace_id;
    context.ownerId = await responsible(tx, worker);
    if (worker.status !== "active") return new WorkerError(403, "WORKER_FORBIDDEN");
    if (worker.expires_at <= now().toISOString() || !context.ownerId) {
      await invalidate(tx, worker, context.ownerId ? "registration_expired" : "owner_unavailable");
      return new WorkerError(403, "WORKER_FORBIDDEN");
    }
    return undefined;
  }

  function expiration(value: string) {
    const time = Date.parse(value);
    const current = now().getTime();
    requireCondition(
      Number.isFinite(time) &&
        time > current &&
        time - current <= registrationDays * 86400000 &&
        value.length <= 35 &&
        /^\d{4}-\d{2}-\d{2}T/.test(value) &&
        /(?:Z|[+-]\d\d:\d\d)$/.test(value),
      400,
      "INVALID_EXPIRY",
    );
    return new Date(time).toISOString();
  }

  function limitError(daily: boolean) {
    const windowMs = daily ? 86400000 : 60000;
    return new WorkerError(
      429,
      daily ? "WORKER_DAILY_LIMIT" : "WORKER_RATE_LIMIT",
      Math.ceil((windowMs - (now().getTime() % windowMs)) / 1000),
    );
  }

  async function throttle(tx: Tx, worker: Worker) {
    const bucket = "minute:" + worker.id;
    const period = now().toISOString().slice(0, 16);
    const row = await tx.selectFrom("worker_limits").selectAll().where("bucket", "=", bucket).executeTakeFirst();
    const attempts = row?.period === period ? row.attempts + 1 : 1;
    if (attempts > minuteLimit) return limitError(false);
    await tx
      .insertInto("worker_limits")
      .values({ bucket, period, attempts })
      .onConflict((oc) => oc.column("bucket").doUpdateSet({ period, attempts }))
      .execute();
    return undefined;
  }

  async function authenticated<T>(
    input: Trace & {
      token: string;
      operation: string;
      projectId?: string;
      taskId?: string;
      runId: string;
      limit?: number;
    },
    execute: (
      tx: Tx,
      worker: Worker,
      dutyId: string,
      audit: Audit,
      validUntil: string,
    ) => Promise<T | WorkerError>,
  ) {
    const context: Audit = {
      runId: input.runId,
      traceparent: input.traceparent,
      projectId: input.projectId,
      taskId: input.taskId,
    };
    const known = operations.includes(input.operation);
    const result = await audited(
      known ? input.operation : "unsupported",
      context,
      async (tx) => {
        requireCondition(
          typeof input.token === "string" && /^pwt_[a-f0-9]{64}$/.test(input.token),
          401,
          "INVALID_TOKEN",
        );
        const hash = await digest(input.token);
        const query = tx
          .selectFrom("worker_tokens as t")
          .innerJoin("worker_credentials as c", "c.digest", "t.credential_digest")
          .innerJoin("worker_duties as d", "d.id", "c.duty_id")
          .select(["d.worker_id", "c.duty_id", "c.valid_until", "t.expires_at"])
          .where("t.digest", "=", hash)
          .where("t.audience", "=", audience);
        const found = await query.executeTakeFirst();
        requireCondition(found, 401, "INVALID_TOKEN");
        const w = await lock(tx, found.worker_id);
        const current = await query.executeTakeFirst();
        requireCondition(current, 401, "INVALID_TOKEN");
        context.dutyId = current.duty_id;
        const denied = await validate(tx, context, w);
        if (denied) return denied;
        const time = now().toISOString();
        if (current.expires_at <= time || (current.valid_until && current.valid_until <= time))
          return new WorkerError(401, "INVALID_TOKEN");
        const rate = await throttle(tx, w);
        if (rate) return rate;
        if (!validRun(input.runId)) return new WorkerError(400, "INVALID_RUN_ID");
        if (
          input.limit !== undefined &&
          (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > pageLimit)
        ) {
          return new WorkerError(400, "INVALID_LIMIT");
        }
        if (!known) return new WorkerError(404, "NOT_FOUND");
        const validUntil =
          current.valid_until && current.valid_until < current.expires_at
            ? current.valid_until
            : current.expires_at;
        return execute(tx, w, current.duty_id, context, validUntil);
      },
      false,
      input.token,
    );
    if (result instanceof WorkerError) throw result;
    return result;
  }

  function repositories(tx: Tx) {
    return createKyselyRepositories(
      tx,
      (error) => {
        throw error;
      },
      undefined,
      driver,
    );
  }

  // Registration locks prevent new jobs while the human bulk-edit lock order
  // is applied across the entire stop set, not separately for each worker.
  async function lockJobs(
    tx: Tx,
    ids: string[],
    scope?: { dutyId: string; projectId: string },
    recoveryIds?: string[],
  ) {
    if (driver !== "postgres" || ids.length === 0) return;
    const duties = tx.selectFrom("worker_duties").select("id").where("worker_id", "in", ids);
    let jobs = tx.selectFrom("worker_assignments")
      .where("duty_id", "in", duties)
      .where("state", "in", ["pending", "working", "waiting"]);
    if (scope) jobs = jobs.where("duty_id", "=", scope.dutyId).where("project_id", "=", scope.projectId);
    if (recoveryIds) jobs = jobs.where(sql<boolean>`id = ANY(${recoveryIds}::text[])`);
    const candidates = await jobs.select("task_id").execute();
    await repositories(tx).tasks.lockByIdsForUpdate(candidates.map(row => row.task_id as TaskPublicId));
    await jobs.select("id").orderBy("task_id").orderBy("id").forUpdate().execute();
  }

  async function invalidate(tx: Tx, worker: Worker, reason: string) {
    await lockJobs(tx, [worker.id]);
    await suspendLocked(tx, worker, reason);
  }

  async function humanTask(tx: Tx, input: Actor & { taskId: string }, write: boolean) {
    const task = await tx
      .selectFrom("tasks")
      .selectAll()
      .where("workspace_id", "=", input.workspaceId)
      .where("id", "=", input.taskId)
      .executeTakeFirst();
    requireCondition(task?.project_id && !task.deleted_at && (!write || !task.completed_at), 404, "NOT_FOUND");
    const repos = repositories(tx);
    const project = write
      ? await repos.projects.findByIdForUpdate(task.project_id as ProjectId)
      : await repos.projects.findById(task.project_id as ProjectId);
    requireCondition(
      project && !project.archivedAt && project.workspaceId === input.workspaceId,
      404,
      "NOT_FOUND",
    );
    const current = !write ? task : await tx
      .selectFrom("tasks")
      .selectAll()
      .$if(driver === "postgres", (q) => q.forUpdate())
      .where("id", "=", task.id)
      .where("version", "=", task.version)
      .where("project_id", "=", project.id)
      .executeTakeFirst();
    requireCondition(current && !current.deleted_at && (!write || !current.completed_at), 409, "VERSION_CONFLICT");
    const userId = input.userId as UserId;
    const role = await resolveActorProjectRole(repos, userId, project);
    const read = await evaluateProjectAuthzInTx({
      repos,
      evaluator: options.evaluator,
      project,
      actor: { actorType: "user", channel: "web", userId },
      resourceType: "task",
      resourceId: task.id,
      resourceVersion: task.version,
      action: "read",
      legacyAllowed: canReadProject(role),
    });
    requireCondition(read.allowed, 404, "NOT_FOUND");

    return { task: current, project, current, userId, role, repos };
  }
  async function availableDuties(tx: Tx, workspaceId: string, projectId: string, dutyId?: string) {
    const time = now().toISOString();
    const rows = await tx
      .selectFrom("worker_duties as d")
      .innerJoin("ai_workers as w", "w.id", "d.worker_id")
      .innerJoin("worker_grants as g", "g.duty_id", "d.id")
      .select(["d.id", "d.name", "w.display_name", "g.operation"])
      .where("w.workspace_id", "=", workspaceId)
      .where("g.project_id", "=", projectId)
      .$if(!!dutyId, (q) => q.where("d.id", "=", dutyId!))
      .where("w.status", "=", "active")
      .where("w.expires_at", ">", time)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("worker_credentials as c")
            .select("c.duty_id")
            .whereRef("c.duty_id", "=", "d.id")
            .where((e) => e.or([e("c.valid_until", "is", null), e("c.valid_until", ">", time)])),
        ),
      )
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("workspace_memberships as m")
            .innerJoin("users as u", "u.id", "m.user_id")
            .select("m.user_id")
            .whereRef("m.workspace_id", "=", "w.workspace_id")
            .where("u.disabled_at", "is", null)
            .where((e) =>
              e.or([e("m.user_id", "=", e.ref("w.owner_id")), e("m.user_id", "=", e.ref("w.backup_owner_id"))]),
            ),
        ),
      )
      .orderBy("w.display_name")
      .orderBy("d.name")
      .execute();
    const ops = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!ops.has(row.id)) ops.set(row.id, new Set());
      ops.get(row.id)!.add(row.operation);
    }
    return rows
      .filter((row) => row.operation === "claim" && ops.get(row.id)!.has("list") && ops.get(row.id)!.has("result"))
      .map((row) => ({ id: row.id, name: row.name, worker: row.display_name }));
  }
  async function assignments(tx: Tx, projectId: string, duties: { id: string }[], taskId?: string) {
    const time = now().toISOString();
    const rows = await tx
      .selectFrom("worker_assignments as a")
      .innerJoin("tasks as t", "t.id", "a.task_id")
      .innerJoin("worker_duties as d", "d.id", "a.duty_id")
      .innerJoin("ai_workers as w", "w.id", "d.worker_id")
      .selectAll("a")
      .select(["t.version as taskVersion", "d.name", "w.display_name"])
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom("workspace_memberships as m")
              .innerJoin("users as u", "u.id", "m.user_id")
              .select("m.user_id")
              .whereRef("m.workspace_id", "=", "t.workspace_id")
              .whereRef("m.user_id", "=", "t.assignee_id")
              .where("u.disabled_at", "is", null),
          )
          .as("hasAssignee"),
      )
      .where("a.project_id", "=", projectId)
      .whereRef("t.project_id", "=", "a.project_id")
      .where("t.completed_at", "is", null)
      .where("t.deleted_at", "is", null)
      .where("a.state", "!=", "closed")
      .where("a.inbox_hidden", "=", 0)
      .$if(!!taskId, (q) => q.where("a.task_id", "=", taskId!))
      .execute();
    const active = new Set(rows.filter((a) => a.state !== "returned").map((a) => a.task_id));
    const ready = new Set(duties.map((d) => d.id));
    return rows
      .filter((a) => a.state !== "returned" || !active.has(a.task_id))
      .map((a) => {
        const attention =
          a.state === "returned"
            ? (a.reason ?? "returned")
            : a.state === "waiting" && a.review_at && a.review_at <= time
              ? "review_due"
              : a.state === "review" && (!ready.has(a.duty_id) || !a.hasAssignee)
                ? "worker_unavailable"
                : null;
        return {
          taskId: a.task_id,
          taskVersion: a.taskVersion,
          assignmentId: a.id,
          claimId: a.claim_id,
          state: a.state,
          worker: a.display_name,
          duty: a.name,
          reason: a.reason,
          attention,
          expiresAt: a.expires_at,
          reviewAt: a.review_at,
          answer: a.answer,
          revisionReason: a.revision_reason,
          releaseNote: a.release_note,
        };
      });
  }
  async function taskInput(
    tx: Tx,
    task: Pick<ProodDatabase["tasks"], "id" | "workspace_id" | "title" | "description" | "due_on">,
  ) {
    const reference = await repositories(tx).businessApps.listTaskSources(task.workspace_id as WorkspaceId, [
      task.id as TaskPublicId,
    ]);
    const sources = (reference[task.id] ?? []).filter((s) => s.appStatus === "active").map((s) => s.url);
    const payload = { title: task.title, description: task.description, dueOn: task.due_on, sources };
    const inputHash = await digest(JSON.stringify(payload));

    return { payload, inputHash };
  }

  return {
    async listJobs(
      input: Trace & { token: string; runId: string; limit?: number; state?: string; cursor?: string },
    ) {
      return authenticated({ ...input, operation: "list" }, async (tx, w, dutyId, context) => {
        const state = input.state ?? "pending";
        requireCondition(state === "pending" || state === "working" || state === "waiting", 400, "INVALID_STATE");
        requireCondition(!input.cursor || /^[a-f0-9-]{36}$/.test(input.cursor), 400, "INVALID_CURSOR");
        const limit = input.limit ?? pageLimit;
        const rows = await tx
          .selectFrom("worker_assignments as a")
          .innerJoin("tasks as t", "t.id", "a.task_id")
          .innerJoin("projects as p", "p.id", "a.project_id")
          .innerJoin("worker_grants as g", (j) =>
            j.onRef("g.duty_id", "=", "a.duty_id").onRef("g.project_id", "=", "p.id"),
          )
          .innerJoin("workspace_memberships as m", (j) =>
            j.onRef("m.workspace_id", "=", "p.workspace_id").onRef("m.user_id", "=", "t.assignee_id"),
          )
          .innerJoin("users as u", "u.id", "m.user_id")
          .select([
            "a.id as assignmentId",
            "a.task_id as taskId",
            "a.project_id as projectId",
            "a.state",
            "a.claim_id as claimId",
            "a.expires_at as expiresAt",
            "a.review_at as reviewAt",
            "a.reason",
            "t.title",
            "t.due_on as dueOn",
            "t.version",
          ])
          .where("a.duty_id", "=", dutyId)
          .where("a.state", "=", state)
          .where("g.operation", "=", "list")
          .where("p.workspace_id", "=", w.workspace_id)
          .where("t.workspace_id", "=", w.workspace_id)
          .whereRef("t.project_id", "=", "p.id")
          .where("p.archived_at", "is", null)
          .where("p.deleted_at", "is", null)
          .where("u.disabled_at", "is", null)
          .where("t.completed_at", "is", null)
          .where("t.deleted_at", "is", null)
          .where("t.triage_state", "in", ["none", "accepted"])
          .$if(state === "working", (q) => q.where("a.expires_at", ">", now().toISOString()))
          .$if(state === "pending", (q) =>
            q.where(
              "p.id",
              "in",
              tx
                .selectFrom("worker_grants")
                .select("project_id")
                .where("duty_id", "=", dutyId)
                .where("operation", "=", "claim"),
            ),
          )
          .where("a.id", ">", input.cursor ?? "")
          .orderBy("a.id")
          .limit(limit + 1)
          .execute();
        const items = rows.slice(0, limit);
        context.resources = items.map((row) => row.taskId);
        context.fields = Object.keys(items[0] ?? {});
        return {
          items,
          hasMore: rows.length > limit,
          nextCursor: rows.length > limit ? items.at(-1)!.assignmentId : null,
        };
      });
    },

    async job(
      input: Trace & {
        token: string;
        runId: string;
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
    ) {
      return authenticated<object>(input, async (tx, w, dutyId, context, validUntil) => {
        const op = input.operation;
        const lookup = op === "operations";
        requireCondition(
          ["claim", "draft", "renew", "wait", "resume", "result", "release", "operations"].includes(op),
          400,
          "INVALID_OPERATION",
        );
        if (typeof input.key !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(input.key))
          return new WorkerError(400, "INVALID_KEY");
        const confirmed = input.confirmedVersion;
        const confirmedHash = input.confirmedInputHash;
        if ((confirmed !== undefined || confirmedHash !== undefined) && (
          op !== "renew" || confirmed === undefined || !Number.isSafeInteger(confirmed) || confirmed < 1 ||
          typeof confirmedHash !== "string" || !/^[a-f0-9]{64}$/.test(confirmedHash)
        ))
          return new WorkerError(400, "INVALID_INPUT");
        const versioned = /^p1\./i.test(input.key);
        const keyDigest = await digest(input.key);
        const replayDeadline = (window: Awaited<ReturnType<typeof readReplayWindow>>) => {
          if (!versioned) return undefined;
          const verdict = evaluateReplayWindow(input.key, window, null,
            Math.min(REPLAY_WINDOW_MS, replayDays * 86400000));
          if (verdict.action === "reject") return verdict.code === "INVALID_INPUT"
            ? new WorkerError(400, "INVALID_KEY") : new WorkerError(410, "KEY_EXPIRED");
          if (verdict.expiresAtMs <= now().getTime()) return new WorkerError(410, "KEY_EXPIRED");
          return verdict.expiresAtMs;
        };
        // Do not hold a shared policy lock while waiting on project/task writers.
        // A collector waiting for an exclusive lock can block their own shared read.
        const preview = await readReplayWindow(tx, driver, "preview");
        const initialDeadline = replayDeadline(preview);
        if (initialDeadline instanceof WorkerError) return initialDeadline;
        const fingerprint = await digest(
          JSON.stringify([
            op,
            input.taskId,
            input.assignmentId,
            input.claimId,
            input.reason,
            input.reviewAt,
            // Keep fingerprints for pre-H2 renewals without an acknowledgement.
            ...(confirmed === undefined ? [] : [confirmed, confirmedHash]),
            ...(op === "result" ? [canonicalizeIdempotencyPayload(input.result)] : []),
          ]),
        );
        const old = await tx
          .selectFrom("worker_operations")
          .selectAll()
          .where("duty_id", "=", dutyId)
          .where("key_digest", "=", keyDigest)
          .executeTakeFirst();
        const legacyExpired = async (window: typeof preview) => {
          const cutoff = window.workerCutoverMs;
          if (versioned || cutoff == null) return false;
          const current = Math.max(window.dbNowMs, window.collectedThroughMs);
          if (current >= cutoff + REPLAY_WINDOW_MS) return true;
          if (old) {
            // A shorter policy applies immediately. Never infer acceptance for pre-v89 digests.
            const expiry = Date.parse(old.expires_at);
            const limit = old.accepted_at == null ? expiry
              : Date.parse(old.accepted_at) + Math.min(REPLAY_WINDOW_MS, replayDays * 86400000);
            return !(Math.min(expiry, limit) > current);
          }
          return current >= cutoff || await hasLegacyGuard(tx, "worker", dutyId, "", keyDigest);
        };
        const missing = new WorkerError(404, "NOT_FOUND");
        if (await legacyExpired(preview)) return new WorkerError(410, "KEY_EXPIRED");
        if (lookup && !old) return missing;
        const assignmentId = old?.assignment_id ?? input.assignmentId;
        requireCondition(assignmentId, 400, "INVALID_INPUT");
        const assignment = await tx
          .selectFrom("worker_assignments")
          .selectAll()
          .where("id", "=", assignmentId)
          .where("duty_id", "=", dutyId)
          .executeTakeFirst();
        if (
          !assignment ||
          assignment.inbox_hidden ||
          assignment.state === "closed" ||
          (assignment.state === "returned" && assignment.reason !== "released")
        )
          return missing;
        context.projectId = assignment.project_id;
        context.taskId = assignment.task_id;
        const project = await repositories(tx).projects.findByIdForUpdate(assignment.project_id as ProjectId);
        if (!project || project.archivedAt || project.workspaceId !== w.workspace_id) return missing;
        const grants = await tx
          .selectFrom("worker_grants")
          .select("operation")
          .where("duty_id", "=", dutyId)
          .where("project_id", "=", project.id)
          .execute();
        const granted = (name: string) => grants.some((g) => g.operation === name);
        if (!granted(op) || (old && !granted(old.operation))) return missing;
        const task = await tx
          .selectFrom("tasks")
          .selectAll()
          .$if(driver === "postgres", (q) => q.forUpdate())
          .where("id", "=", assignment.task_id)
          .where("project_id", "=", project.id)
          .where("workspace_id", "=", w.workspace_id)
          .where("completed_at", "is", null)
          .where("deleted_at", "is", null)
          .where("triage_state", "in", ["none", "accepted"])
          .executeTakeFirst();
        if (!task?.assignee_id || !(await member(tx, w.workspace_id, task.assignee_id))) return missing;
        const current = await tx
          .selectFrom("worker_assignments")
          .selectAll()
          .where("id", "=", assignment.id)
          .executeTakeFirst();
        if (!current || current.version !== assignment.version) return missing;
        const { payload, inputHash } = await taskInput(tx, task);
        // Take the policy lock after task locks, then sample the live lease clock.
        const policy = await readReplayWindow(tx, driver);
        if (await legacyExpired(policy)) return new WorkerError(410, "KEY_EXPIRED");
        const deadline = replayDeadline(policy);
        if (deadline instanceof WorkerError) return deadline;
        const time = now();
        const iso = time.toISOString();
        if (validUntil <= iso) return new WorkerError(401, "INVALID_TOKEN");
        if (w.expires_at <= iso) return new WorkerError(403, "WORKER_FORBIDDEN");
        const cutoff = versioned ? null : policy.workerCutoverMs;
        const accepted = cutoff == null && !versioned ? time.getTime() : Math.max(policy.dbNowMs, policy.collectedThroughMs);
        const duration = cutoff == null ? replayDays * 86400000 : Math.min(REPLAY_WINDOW_MS, replayDays * 86400000);
        const receiptExpiry = new Date(deadline ?? (accepted + duration)).toISOString();
        const metadata = { replay_format: versioned ? "p1" : "legacy", accepted_at: new Date(accepted).toISOString() };
        const reserveLegacy = async () => {
          if (cutoff == null) return;
          await tx.insertInto("legacy_replay_guards").values({
            service: "worker", principal: dutyId, operation: "", key_digest: keyDigest,
            retire_at: new Date(cutoff).toISOString(),
          }).execute();
        };
        if (old && old.expires_at <= iso) return new WorkerError(410, "KEY_EXPIRED");
        if (old && !lookup && old.fingerprint !== fingerprint) return new WorkerError(409, "KEY_CONFLICT");
        if (!lookup && task.id !== input.taskId) return missing;
        const response = (
          row: import("kysely").Selectable<ProodDatabase["worker_operations"]>,
          live: Pick<typeof current, "state" | "claim_id" | "expires_at" | "input_hash" | "base_version">,
        ) => {
          const claimValid = !!row.claim_id && row.claim_id === live.claim_id &&
            (live.state === "waiting" ||
              (live.state === "working" && !!live.expires_at && live.expires_at > now().toISOString()));
          const expose = claimValid && live.state === "working" && ["claim", "resume"].includes(row.operation);
          const result = {
            assignmentId: row.assignment_id,
            claimId: row.claim_id,
            state: row.state,
            currentState: live.state,
            claimValid,
            version: row.task_version,
            expiresAt: row.lease_until,
            ...(row.operation === "result" ? { changed: inputHash !== row.input_hash } : {}),
            ...(row.operation === "renew" && claimValid && live.state === "working"
              ? { baseVersion: live.base_version, currentVersion: task.version, changed: inputHash !== live.input_hash }
              : {}),
            ...(expose
              ? {
                  ...payload,
                  inputHash,
                  revisionReason: current.revision_reason,
                  answer: row.operation === "resume" ? current.answer : null,
                  currentVersion: task.version,
                  changed: inputHash !== row.input_hash,
                }
              : {}),
          };
          context.fields = Object.keys(result);
          return result;
        };
        if (op === "draft") {
          if (!granted("claim") || !granted("renew") || !granted("result")) return missing;
          if (old && !input.verifyDraft) return new WorkerError(409, "DRAFT_ALREADY_REQUESTED");
          if (input.verifyDraft && (!old || old.input_hash !== inputHash)) return missing;
        } else if (old) return response(old, current);
        if (current.state === "working" && (!current.expires_at || current.expires_at <= iso))
          return new WorkerError(409, "LEASE_EXPIRED");
        if (current.state === "returned") return missing;
        if (
          op === "claim"
            ? current.state !== "pending"
            : !current.claim_id ||
              input.claimId !== current.claim_id ||
              !(
                (current.state === "working" && op !== "resume") ||
                (current.state === "waiting" && (op === "resume" || op === "release"))
              )
        )
          return new WorkerError(409, "INVALID_CLAIM");
        if (op === "draft") {
          if (current.input_hash !== inputHash || !context.ownerId)
            return new WorkerError(409, "VERSION_CONFLICT");
          const prompt = JSON.stringify({
            title: payload.title,
            description: payload.description,
            dueOn: payload.dueOn,
            revisionReason: current.revision_reason,
            answer: current.answer,
          });
          if (new TextEncoder().encode(prompt).length > 7000) return new WorkerError(400, "INPUT_TOO_LONG");
          if (!input.verifyDraft) {
            await reserveLegacy();
            await tx
              .insertInto("worker_operations")
              .values({
                duty_id: dutyId,
                key_digest: keyDigest,
                assignment_id: assignmentId,
                operation: op,
                fingerprint,
                claim_id: current.claim_id,
                task_version: task.version,
                state: current.state,
                lease_until: current.expires_at,
                input_hash: inputHash,
                ...metadata, expires_at: receiptExpiry,
              })
              .execute();
          }
          context.fields = ["title", "description", "dueOn", "revisionReason", "answer"];
          return {
            workspaceId: w.workspace_id,
            projectId: project.id,
            ownerId: context.ownerId,
            taskId: task.id,
            prompt,
          };
        }
        if (confirmed !== undefined && (confirmed !== task.version || confirmedHash !== inputHash))
          return new WorkerError(409, "VERSION_CONFLICT");
        if (op === "result") {
          const body = input.result;
          if (
            current.base_version === null ||
            !current.input_hash ||
            (body?.baseVersion !== undefined && body.baseVersion !== current.base_version)
          )
            return new WorkerError(409, "BASE_VERSION_CONFLICT");
          const dutyRow = await tx
            .selectFrom("worker_duties")
            .select("origins_json")
            .where("id", "=", dutyId)
            .executeTakeFirstOrThrow();
          // Return validation denials before writing the result so the request
          // counter and denial audit commit together. Write failures must roll back.
          let parsed: ReturnType<typeof validateSubmission>;
          try {
            parsed = validateSubmission(body ?? {}, JSON.parse(dutyRow.origins_json), summaryLimit);
          } catch (error) {
            if (error instanceof WorkerError) return error;
            throw error;
          }
          const submittedAt = now().toISOString();
          if (validUntil <= submittedAt) return new WorkerError(401, "INVALID_TOKEN");
          if (w.expires_at <= submittedAt) return new WorkerError(403, "WORKER_FORBIDDEN");
          if (!current.expires_at || current.expires_at <= submittedAt)
            return new WorkerError(409, "LEASE_EXPIRED");
          await tx
            .insertInto("worker_results")
            .values({
              assignment_id: assignmentId,
              claim_id: current.claim_id!,
              base_version: current.base_version,
              input_hash: current.input_hash,
              submitted_at: submittedAt,
              summary: parsed.summary,
              links_json: JSON.stringify(parsed.links),
              artifacts_json: JSON.stringify(parsed.artifacts),
              hidden: 0,
              returned_at: null,
              returned_by: null,
              return_reason: null,
            })
            .execute();
        }
        if (op === "wait") {
          const deadline = Date.parse(input.reviewAt ?? "");
          if (
            !["materials", "decision", "external"].includes(input.reason ?? "") ||
            !input.reviewAt?.endsWith("Z") ||
            !isValidIsoTimestamp(input.reviewAt) ||
            !(deadline > time.getTime() && deadline - time.getTime() <= reviewDays * 86400000)
          )
            return new WorkerError(400, "INVALID_WAIT");
        }
        if (op === "release" && !input.reason?.trim()) return new WorkerError(400, "INVALID_REASON");
        if (op === "claim") {
          const bucket = "day:" + w.id;
          const period = iso.slice(0, 10);
          const day = await tx
            .selectFrom("worker_limits")
            .selectAll()
            .where("bucket", "=", bucket)
            .executeTakeFirst();
          const attempts = day?.period === period ? day.attempts + 1 : 1;
          if (attempts > dailyLimit) return limitError(true);
          await tx
            .insertInto("worker_limits")
            .values({ bucket, period, attempts })
            .onConflict((c) => c.column("bucket").doUpdateSet({ period, attempts }))
            .execute();
        }
        const start = op === "claim" || op === "resume";
        const state =
          op === "result" ? "review" : op === "wait" ? "waiting" : op === "release" ? "returned" : "working";
        const claimId = start ? crypto.randomUUID() : current.claim_id;
        const lease =
          state === "working"
            ? new Date(Math.min(Date.parse(w.expires_at), time.getTime() + leaseSeconds * 1000)).toISOString()
            : null;
        const updated = await tx
          .updateTable("worker_assignments")
          .set({
            state,
            claim_id: state === "returned" || state === "review" ? null : claimId,
            expires_at: lease,
            version: current.version + 1,
            reason: op === "release" ? "released" : (input.reason ?? null),
            release_note: op === "release" ? label(input.reason!, 500) : null,
            ...(op === "wait" ? { answer: null } : {}),
            review_at: op === "wait" ? new Date(input.reviewAt!).toISOString() : null,
            ...(start || confirmed !== undefined ? { base_version: task.version, input_hash: inputHash } : {}),
          })
          .where("id", "=", assignmentId)
          .where("version", "=", current.version)
          .$if(op === "result" || op === "renew", (q) =>
            q
              .where("state", "=", "working")
              .where("claim_id", "=", input.claimId!)
              .where("expires_at", ">", now().toISOString()),
          )
          .returning(["id", "state", "claim_id", "expires_at", "input_hash", "base_version"])
          .executeTakeFirst();
        requireCondition(updated, 409, "VERSION_CONFLICT");
        if (op === "release") context.reason = "released";
        const receipt = {
          duty_id: dutyId,
          key_digest: keyDigest,
          assignment_id: assignmentId,
          operation: op,
          fingerprint,
          claim_id: claimId,
          task_version: op === "result" ? current.base_version! : task.version,
          state,
          lease_until: lease,
          input_hash: op === "result" ? current.input_hash! : inputHash,
          ...metadata, expires_at: receiptExpiry,
        };
        await reserveLegacy();
        await tx.insertInto("worker_operations").values(receipt).execute();
        return response(receipt, updated);
      });
    },

    async recoverJobs() {
      const time = now().toISOString();
      const failures: Error[] = [];
      try {
        await run(tx => tx.deleteFrom("worker_operations").where("expires_at", "<=", time).execute());
      } catch (cause) {
        failures.push(new Error("Worker receipt cleanup failed", { cause }));
      }
      // Account changes need not update the task row. Recheck membership again
      // inside the worker transaction before returning each affected assignment.
      const missingAssignee = (column: "a.task_id" | "worker_assignments.task_id") => sql<boolean>`NOT EXISTS (
        SELECT 1 FROM tasks t
        JOIN workspace_memberships m ON m.workspace_id = t.workspace_id AND m.user_id = t.assignee_id
        JOIN users u ON u.id = m.user_id AND u.disabled_at IS NULL
        WHERE t.id = ${sql.ref(column)}
      )`;
      const active = await run(tx => tx
        .selectFrom("ai_workers as w")
        .select("w.id")
        .where("w.status", "=", "active")
        .where((eb) =>
          eb.or([
            eb("w.expires_at", "<=", time),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("workspace_memberships as m")
                  .innerJoin("users as u", "u.id", "m.user_id")
                  .select("u.id")
                  .whereRef("m.workspace_id", "=", "w.workspace_id")
                  .where("u.disabled_at", "is", null)
                  .where((e) =>
                    e.or([e("u.id", "=", e.ref("w.owner_id")), e("u.id", "=", e.ref("w.backup_owner_id"))]),
                  ),
              ),
            ),
            eb.exists(
              eb
                .selectFrom("worker_assignments as a")
                .innerJoin("worker_duties as d", "a.duty_id", "d.id")
                .select("a.id")
                .whereRef("d.worker_id", "=", "w.id")
                .where("a.state", "in", ["pending", "working", "waiting"])
                .where((e) =>
                  e.or([
                    missingAssignee("a.task_id"),
                    e.and([e("a.state", "=", "working"), e("a.expires_at", "<=", time)]),
                  ]),
                ),
            ),
          ]),
        )
        .orderBy("w.id")
        .execute());
      const recover = (id: string) =>
        run(async (tx) => {
          const worker = await lock(tx, id);
          if (worker.status !== "active") return;
          const context: Audit = { workerId: id, workspaceId: worker.workspace_id };
          if (await validate(tx, context, worker)) {
            context.reason = context.ownerId ? "registration_expired" : "owner_unavailable";
            await record(tx, "recover", context);
            return;
          }
          const duties = tx.selectFrom("worker_duties").select("id").where("worker_id", "=", id);
          // Never queue a lease sweep behind unrelated work. Freeze the
          // candidate IDs before locking, then recheck eligibility on update.
          let selected = sql<boolean>`TRUE`;
          if (driver === "postgres") {
            const candidates = await tx.selectFrom("worker_assignments")
              .select("id")
              .where("duty_id", "in", duties)
              .where("state", "in", ["pending", "working", "waiting"])
              .where(eb => eb.or([
                missingAssignee("worker_assignments.task_id"),
                eb.and([eb("state", "=", "working"), eb("expires_at", "<=", time)]),
              ]))
              .execute();
            if (!candidates.length) return;
            const recoveryIds = candidates.map(row => row.id);
            await lockJobs(tx, [id], undefined, recoveryIds);
            selected = sql<boolean>`id = ANY(${recoveryIds}::text[])`;
          }
          const unassigned = await tx
            .updateTable("worker_assignments")
            .set({
              state: "returned",
              reason: "assignee_unavailable",
              claim_id: null,
              expires_at: null,
              review_at: null,
              version: sql<number>`version+1`,
            })
            .where("duty_id", "in", duties)
            .where(selected)
            .where("state", "in", ["pending", "working", "waiting"])
            .where(missingAssignee("worker_assignments.task_id"))
            .returning(["task_id", "duty_id"])
            .execute();
          for (const row of unassigned)
            await record(tx, "recover", {
              ...context,
              taskId: row.task_id,
              dutyId: row.duty_id,
              reason: "assignee_unavailable",
            });
          const expired = await tx
            .updateTable("worker_assignments")
            .set({
              state: "returned",
              reason: "lease_expired",
              claim_id: null,
              expires_at: null,
              version: sql<number>`version+1`,
            })
            .where("duty_id", "in", duties)
            .where(selected)
            .where("state", "=", "working")
            .where("expires_at", "<=", time)
            .returning(["task_id", "duty_id"])
            .execute();
          for (const row of expired)
            await record(tx, "recover", {
              ...context,
              taskId: row.task_id,
              dutyId: row.duty_id,
              reason: "lease_expired",
            });
        });
      for (const { id } of active) {
        try {
          await recover(id);
        } catch (cause) {
          failures.push(new Error("Assignment recovery failed for worker " + id, { cause }));
        }
      }
      if (failures.length) throw new AggregateError(failures, "Worker recovery incomplete");
    },

    async inbox(input: Actor & { projectId: string }) {
      const context: Audit = { ...input };
      return audited(
        "inbox",
        context,
        async (tx) => {
          const repos = repositories(tx),
            userId = input.userId as UserId;
          const project = await repos.projects.findByIdForUpdate(input.projectId as ProjectId);
          requireCondition(
            project && !project.archivedAt && project.workspaceId === input.workspaceId,
            404,
            "NOT_FOUND",
          );
          const role = await resolveActorProjectRole(repos, userId, project);
          const actor = { actorType: "user", channel: "web", userId } as const;
          const base = {
            repos,
            evaluator: options.evaluator,
            project,
            actor,
            action: "read",
            legacyAllowed: canReadProject(role),
          } as const;
          const access = await evaluateProjectAuthzInTx({
            ...base,
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
          });
          requireCondition(access.allowed, 404, "NOT_FOUND");
          const rows = await assignments(tx, project.id, await availableDuties(tx, input.workspaceId, project.id));
          const items = [];
          for (const row of rows) {
            if (!row.attention && row.state !== "review") continue;
            const read = await evaluateProjectAuthzInTx({
              ...base,
              resourceType: "task",
              resourceId: row.taskId,
              resourceVersion: row.taskVersion,
            });
            if (read.allowed)
              items.push({ taskId: row.taskId, review: row.state === "review", attention: row.attention });
          }
          context.fields = ["taskId", "review", "attention"];
          return { items };
        },
        true,
      );
    },
    async results(input: Actor & { taskId: string }) {
      const context: Audit = { ...input };
      return audited(
        "results",
        context,
        async (tx) => {
          const { task, project, role, repos, userId } = await humanTask(tx, input, false);
          const write = await evaluateProjectAuthzInTx({
            repos,
            evaluator: options.evaluator,
            project,
            actor: { actorType: "user", channel: "web", userId },
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          });
          const duties = await availableDuties(tx, input.workspaceId, project.id);
          const [current] = await assignments(tx, project.id, duties, task.id);
          const canEdit = write.allowed && !task.completed_at;
          const available =
            canEdit &&
            (!current || current.state === "returned") &&
            task.assignee_id &&
            (await member(tx, input.workspaceId, task.assignee_id)) &&
            ["accepted", "none"].includes(task.triage_state)
              ? duties
              : [];
          context.projectId = project.id;
          const rows = await tx
            .selectFrom("worker_results as r")
            .innerJoin("worker_assignments as a", "a.id", "r.assignment_id")
            .innerJoin("worker_duties as d", "d.id", "a.duty_id")
            .selectAll("r")
            .select(["a.duty_id", "a.state", "d.origins_json"])
            .where("a.task_id", "=", task.id)
            .where("a.project_id", "=", project.id)
            .where("r.hidden", "=", 0)
            .orderBy("r.submitted_at", "desc")
            .orderBy("r.assignment_id")
            .execute();
          const inputHash = rows.length ? (await taskInput(tx, task)).inputHash : null;
          const items = rows.map((row) => {
            const origins: string[] = JSON.parse(row.origins_json);
            const links = (JSON.parse(row.links_json) as string[]).filter((url) => permittedLink(url, origins));
            const artifacts = (JSON.parse(row.artifacts_json) as Artifact[])
              .filter((a) => permittedLink(a.url, origins))
              .map(({ acceptance, ...artifact }) => ({
                ...artifact,
                acceptance: acceptance
                  ? {
                      ...acceptance,
                      source: "worker_reported",
                      versionMatches: acceptance.version === artifact.version,
                    }
                  : null,
              }));
            return {
              assignmentId: row.assignment_id,
              dutyId: row.duty_id,
              state: row.state,
              submittedAt: row.submitted_at,
              baseVersion: row.base_version,
              changed: row.input_hash !== inputHash,
              summary: row.summary,
              links,
              artifacts,
              returnedAt: row.returned_at,
              returnedBy: row.returned_by,
              returnReason: row.return_reason,
            };
          });
          context.fields = ["current", "duties", "canEdit", ...Object.keys(items[0] ?? {})];
          return {
            items,
            current: current ?? null,
            duties: available,
            canEdit,
            taskVersion: task.version,
            needsPerson:
              canEdit &&
              duties.length > 0 &&
              !task.assignee_id &&
              ["accepted", "none"].includes(task.triage_state),
          };
        },
        true,
      );
    },
    async manageJob(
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
    ) {
      const context: Audit = { workspaceId: input.workspaceId, userId: input.userId, taskId: input.taskId };
      return audited(
        input.action,
        context,
        async (tx) => {
          const assigning = input.action === "assign";
          const active = tx
            .selectFrom("worker_assignments")
            .selectAll()
            .where("task_id", "=", input.taskId)
            .where("state", "in", ["pending", "working", "waiting", "review"]);
          const dutyId = assigning
            ? input.dutyId
            : (await active.where("id", "=", input.assignmentId ?? "").executeTakeFirst())?.duty_id;
          requireCondition(dutyId, 404, "NOT_FOUND");
          const w = await duty(tx, dutyId, input.workspaceId);
          context.dutyId = dutyId;
          context.workerId = w.id;
          context.ownerId = await responsible(tx, w);
          const { task, project, current, userId, role, repos } = await humanTask(tx, input, true);
          const allowed = await evaluateProjectAuthzInTx({
            repos,
            evaluator: options.evaluator,
            project,
            actor: { actorType: "user", channel: "web", userId },
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          });
          requireCondition(allowed.allowed, 404, "NOT_FOUND");
          context.projectId = project.id;
          const previous = await active.executeTakeFirst();
          if (assigning) {
            requireCondition(input.expectedVersion === current.version && !previous, 409, "VERSION_CONFLICT");
            requireCondition(
              current.assignee_id &&
                (await member(tx, input.workspaceId, current.assignee_id)) &&
                ["accepted", "none"].includes(current.triage_state),
              409,
              "INELIGIBLE_TASK",
            );
            requireCondition((await availableDuties(tx, input.workspaceId, project.id, dutyId)).length > 0);
            const id = crypto.randomUUID();
            await tx
              .insertInto("worker_assignments")
              .values({
                id,
                task_id: task.id,
                project_id: project.id,
                duty_id: dutyId,
                state: "pending",
                requested_by: userId,
                version: 1,
              })
              .execute();
            return { assignmentId: id, state: "pending" };
          }
          requireCondition(previous && previous.id === input.assignmentId, 409, "VERSION_CONFLICT");
          if (input.action === "sendBack") {
            requireCondition(previous.state === "review", 409, "INVALID_STATE");
            const reason = label(input.reason ?? "", 2000);
            requireCondition(!reason.includes("\0"), 400, "INVALID_REASON");
            const retry =
              current.assignee_id &&
              (await member(tx, input.workspaceId, current.assignee_id)) &&
              ["none", "accepted"].includes(current.triage_state) &&
              (await availableDuties(tx, input.workspaceId, project.id, dutyId)).length > 0;
            const time = now().toISOString();
            const updated = await tx
              .updateTable("worker_results")
              .set({ returned_by: userId, returned_at: time, return_reason: reason })
              .where("assignment_id", "=", previous.id)
              .where("hidden", "=", 0)
              .where("returned_at", "is", null)
              .returning("assignment_id")
              .executeTakeFirst();
            requireCondition(updated, 409, "INVALID_STATE");
            const revised = await tx
              .updateTable("worker_assignments")
              .set({
                state: retry ? "closed" : "returned",
                reason: retry ? "revision_requested" : "worker_unavailable",
                version: previous.version + 1,
              })
              .where("id", "=", previous.id)
              .where("version", "=", previous.version)
              .where("state", "=", "review")
              .returning("id")
              .executeTakeFirst();
            requireCondition(revised, 409, "VERSION_CONFLICT");
            if (!retry) return { assignmentId: previous.id, state: "returned" };
            const id = crypto.randomUUID();
            await tx
              .insertInto("worker_assignments")
              .values({
                id,
                task_id: task.id,
                project_id: project.id,
                duty_id: dutyId,
                state: "pending",
                requested_by: userId,
                revision_reason: reason,
                version: 1,
              })
              .execute();
            return { assignmentId: id, state: "pending" };
          }
          const returning = input.action === "takeBack";
          requireCondition(
            returning ||
              (input.action === "answer" && previous.state === "waiting" && previous.claim_id === input.claimId),
            409,
            "INVALID_STATE",
          );
          await tx
            .updateTable("worker_assignments")
            .set({
              ...(returning
                ? {
                    state: "returned" as const,
                    reason: "taken_back",
                    claim_id: null,
                    expires_at: null,
                    review_at: null,
                  }
                : { answer: label(input.answer ?? "", 2000) }),
              version: previous.version + 1,
            })
            .where("id", "=", previous.id)
            .execute();
          return { assignmentId: previous.id, state: returning ? "returned" : "waiting" };
        },
        input.action === "takeBack",
      );
    },

    async register(
      input: Actor & {
        displayName: string;
        ownerId: string;
        backupId: string | null;
        expiresAt: string;
        duties: Array<{ name: string; origins: string[] }>;
      },
    ) {
      const context: Audit = { userId: input.userId, workspaceId: input.workspaceId, ownerId: input.ownerId };
      return audited("register", context, async (tx) => {
        await admin(tx, input);
        requireCondition(await member(tx, input.workspaceId, input.ownerId));
        if (input.backupId !== null) {
          requireCondition(
            input.backupId !== input.ownerId && (await member(tx, input.workspaceId, input.backupId)),
          );
        }
        requireCondition(
          Array.isArray(input.duties) && input.duties.length > 0 && input.duties.length <= 100,
          400,
          "INVALID_INPUT",
        );
        const id = crypto.randomUUID();
        context.workerId = id;
        const duties = input.duties.map((d) => {
          requireCondition(d && Array.isArray(d.origins) && d.origins.length <= 100, 400, "INVALID_INPUT");
          return {
            id: crypto.randomUUID(),
            worker_id: id,
            name: label(d.name),
            origins_json: JSON.stringify(d.origins.map(origin)),
          };
        });
        requireCondition(new Set(duties.map((d) => d.name)).size === duties.length, 400, "INVALID_INPUT");
        await tx
          .insertInto("ai_workers")
          .values({
            id,
            workspace_id: input.workspaceId,
            owner_id: input.ownerId,
            backup_owner_id: input.backupId,
            display_name: label(input.displayName),
            expires_at: expiration(input.expiresAt),
            version: 1,
            status: "active",
            generation: 1,
          })
          .execute();
        await tx.insertInto("worker_duties").values(duties).execute();
        return { id, version: 1, duties: duties.map(({ id, name }) => ({ id, name })) };
      });
    },

    async audit(input: Actor & { cursor?: string; limit?: number }) {
      const context: Audit = { workspaceId: input.workspaceId, userId: input.userId };
      return audited(
        "audit",
        context,
        async (tx) => {
          await admin(tx, input);
          const limit = input.limit ?? 50;
          requireCondition(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 400, "INVALID_LIMIT");
          // Bound the query to the recorded workspace, even when the worker is no longer registered.
          const scoped = tx.selectFrom("worker_audit").where("workspace_id", "=", input.workspaceId);
          let page = scoped.selectAll();
          if (input.cursor !== undefined) {
            requireCondition(/^[a-f0-9-]{36,64}$/.test(input.cursor), 400, "INVALID_CURSOR");
            const before = await scoped
              .select(["id", "occurred_at"])
              .where("id", "=", input.cursor)
              .executeTakeFirst();
            requireCondition(before, 400, "INVALID_CURSOR");
            page = page.where((eb) =>
              eb.or([
                eb("occurred_at", "<", before.occurred_at),
                eb.and([eb("occurred_at", "=", before.occurred_at), eb("id", "<", before.id)]),
              ]),
            );
          }
          const rows = await page
            .orderBy("occurred_at", "desc")
            .orderBy("id", "desc")
            .limit(limit + 1)
            .execute();
          const items = rows.slice(0, limit).map((row) => {
            const details = JSON.parse(row.details_json);
            return {
              id: row.id,
              firstAt: row.occurred_at,
              lastAt: row.last_at,
              count: row.attempts,
              operation: row.operation,
              actor: details.actor,
              userId: details.userId,
              workerId: row.worker_id,
              dutyId: row.duty_id,
              ownerId: row.owner_id,
              runId: row.run_id,
              traceparent: row.traceparent,
              projectId: details.projectId,
              taskId: details.taskId,
              resources: details.resources,
              fields: details.fields,
              outcome: details.outcome,
              code: details.code,
              reason:
                row.operation === "release"
                  ? details.outcome === "succeeded"
                    ? "released"
                    : undefined
                  : details.reason,
            };
          });
          context.fields = Object.keys(items[0] ?? {});
          return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
        },
        true,
      );
    },
    async list(input: Actor) {
      return audited(
        "admin_list",
        { userId: input.userId, workspaceId: input.workspaceId },
        async (tx) => {
          await admin(tx, input);
          const workers = await tx
            .selectFrom("ai_workers")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId)
            .execute();
          const duties = await tx
            .selectFrom("worker_duties as d")
            .innerJoin("ai_workers as w", "w.id", "d.worker_id")
            .where("w.workspace_id", "=", input.workspaceId)
            .selectAll("d")
            .execute();
          const grants = await tx
            .selectFrom("worker_grants as g")
            .innerJoin("worker_duties as d", "g.duty_id", "d.id")
            .innerJoin("ai_workers as w", "w.id", "d.worker_id")
            .where("w.workspace_id", "=", input.workspaceId)
            .selectAll("g")
            .execute();
          return workers.map((w) => ({
            id: w.id,
            displayName: w.display_name,
            ownerId: w.owner_id,
            backupId: w.backup_owner_id,
            expiresAt: w.expires_at,
            status: w.status,
            version: w.version,
            duties: duties
              .filter((d) => d.worker_id === w.id)
              .map((d) => ({
                id: d.id,
                name: d.name,
                origins: JSON.parse(d.origins_json) as string[],
                grants: grants
                  .filter((g) => g.duty_id === d.id)
                  .map((g) => ({ projectId: g.project_id, operation: g.operation })),
              })),
          }));
        },
        true,
      );
    },

    async grant(
      input: Actor & { dutyId: string; projectId: string; operations: string[]; expectedVersion: number },
    ) {
      const context: Audit = {
        userId: input.userId,
        workspaceId: input.workspaceId,
        dutyId: input.dutyId,
        projectId: input.projectId,
      };
      return audited("grant", context, async (tx) => {
        await admin(tx, input);
        const w = await duty(tx, input.dutyId, input.workspaceId);
        context.workerId = w.id;
        context.ownerId = await responsible(tx, w);
        requireCondition(w.version === input.expectedVersion, 409, "VERSION_CONFLICT");
        requireCondition(
          Array.isArray(input.operations) &&
            input.operations.every((op) => operations.includes(op)) &&
            new Set(input.operations).size === input.operations.length,
          400,
          "INVALID_OPERATION",
        );
        const project = await tx
          .selectFrom("projects")
          .select(["id", "deleted_at", "archived_at"])
          .where("workspace_id", "=", input.workspaceId)
          .where("id", "=", input.projectId)
          .executeTakeFirst();
        requireCondition(project, 404, "NOT_FOUND");
        if (input.operations.length) {
          requireCondition(
            !project.archived_at &&
              !project.deleted_at &&
              w.status === "active" &&
              context.ownerId &&
              w.expires_at > now().toISOString(),
          );
        }
        const old = await tx
          .deleteFrom("worker_grants")
          .where("duty_id", "=", input.dutyId)
          .where("project_id", "=", input.projectId)
          .returning("operation")
          .execute();
        if (old.some((r) => !input.operations.includes(r.operation))) {
          await lockJobs(tx, [w.id], input);
          await returnToHumans(tx, w, "permission_revoked", input);
        }
        if (input.operations.length) {
          await tx
            .insertInto("worker_grants")
            .values(
              input.operations.map((operation) => ({
                operation,
                project_id: input.projectId,
                duty_id: input.dutyId,
              })),
            )
            .execute();
        }
        await tx
          .updateTable("ai_workers")
          .set({ version: w.version + 1 })
          .where("id", "=", w.id)
          .execute();
        return { version: w.version + 1 };
      });
    },

    async extend(
      input: Actor & { workerId: string; ownerId: string; expiresAt: string; expectedVersion: number },
    ) {
      const context: Audit = { userId: input.userId, workspaceId: input.workspaceId, workerId: input.workerId };
      return audited("extend", context, async (tx) => {
        const w = await lock(tx, input.workerId, input.workspaceId);
        context.ownerId = await responsible(tx, w);
        requireCondition(context.ownerId && context.ownerId === input.userId && input.ownerId === input.userId);
        requireCondition(w.version === input.expectedVersion, 409, "VERSION_CONFLICT");
        const expires_at = expiration(input.expiresAt);
        requireCondition(expires_at > w.expires_at, 400, "INVALID_EXPIRY");
        // Extending after expiration must not resurrect old credentials or work.
        if (w.status === "active" && w.expires_at <= now().toISOString())
          await invalidate(tx, w, "registration_expired");
        await tx
          .updateTable("ai_workers")
          .set({ version: w.version + 1, expires_at })
          .where("id", "=", w.id)
          .execute();
        return { version: w.version + 1 };
      });
    },

    async stop(input: Actor & { workerIds: string[]; all?: boolean; reason: string; cli?: boolean }) {
      const context: Audit = {
        userId: input.userId,
        workspaceId: input.workspaceId,
        cli: input.cli,
        workerIds: input.workerIds,
      };
      return audited(
        "stop",
        context,
        async (tx) => {
          context.reason = label(input.reason, 500);
          requireCondition(
            Array.isArray(input.workerIds) && (input.all ? !input.workerIds.length : input.workerIds.length > 0),
            400,
            "INVALID_INPUT",
          );
          const isAdmin =
            input.cli === true || (await member(tx, input.workspaceId, input.userId))?.role === "admin";
          if (input.all) requireCondition(isAdmin);
          const targets = input.all
            ? (
                await tx
                  .selectFrom("ai_workers")
                  .select("id")
                  .where("workspace_id", "=", input.workspaceId)
                  .where("status", "=", "active")
                  .execute()
              ).map((r) => r.id)
            : input.workerIds;
          const locked: { worker: Worker; ownerId: Audit["ownerId"] }[] = [];
          for (const id of Array.from(new Set(targets)).sort()) {
            const w = await lock(tx, id, input.workspaceId);
            context.workerId = w.id;
            context.ownerId = await responsible(tx, w);
            requireCondition(isAdmin || (context.ownerId && context.ownerId === input.userId));
            locked.push({ worker: w, ownerId: context.ownerId });
          }
          await lockJobs(tx, locked.filter(({ worker }) => worker.status !== "suspended").map(({ worker }) => worker.id));
          for (const { worker: w, ownerId } of locked) {
            context.workerId = w.id;
            context.ownerId = ownerId;
            if (w.status !== "suspended") await suspendLocked(tx, w, "stopped");
            if (input.all || input.workerIds.length > 1)
              await record(tx, "stop_member", { ...context, workerIds: undefined });
          }
          return { stopped: true, count: new Set(targets).size };
        },
        true,
      );
    },

    async restart(input: Actor & { workerId: string; expectedVersion: number }) {
      const context: Audit = { userId: input.userId, workspaceId: input.workspaceId, workerId: input.workerId };
      return audited("restart", context, async (tx) => {
        await admin(tx, input);
        const w = await lock(tx, input.workerId, input.workspaceId);
        requireCondition(w.version === input.expectedVersion, 409, "VERSION_CONFLICT");
        context.ownerId = await responsible(tx, w);
        requireCondition(w.status === "suspended" && w.expires_at > now().toISOString() && context.ownerId);
        await tx
          .updateTable("ai_workers")
          .set({ version: w.version + 1, status: "active" })
          .where("id", "=", w.id)
          .execute();
        return { version: w.version + 1 };
      });
    },

    async issue(input: Actor & { dutyId: string }) {
      const context: Audit = { userId: input.userId, workspaceId: input.workspaceId, dutyId: input.dutyId };
      const result = await audited("issue", context, async (tx) => {
        await admin(tx, input);
        const w = await duty(tx, input.dutyId, input.workspaceId);
        const denied = await validate(tx, context, w);
        if (denied) return denied;
        const old = tx.selectFrom("worker_credentials").select("digest").where("duty_id", "=", input.dutyId);
        await tx.deleteFrom("worker_tokens").where("credential_digest", "in", old).execute();
        await tx.deleteFrom("worker_credentials").where("duty_id", "=", input.dutyId).execute();
        const credential = "pwc_" + randomHex(32);
        await tx
          .insertInto("worker_credentials")
          .values({ duty_id: input.dutyId, digest: await digest(credential), valid_until: null })
          .execute();
        return { credential };
      });
      if (result instanceof WorkerError) throw result;
      return result;
    },

    async exchange(input: { credential: string } & Trace) {
      const context: Audit = { runId: input.runId, traceparent: input.traceparent };
      const result = await audited(
        "exchange",
        context,
        async (tx) => {
          requireCondition(
            typeof input.credential === "string" && /^pwc_[a-f0-9]{64}$/.test(input.credential),
            401,
            "INVALID_CREDENTIAL",
          );
          requireCondition(input.runId === undefined || validRun(input.runId), 400, "INVALID_RUN_ID");
          const credential_digest = await digest(input.credential);
          const query = tx
            .selectFrom("worker_credentials as c")
            .innerJoin("worker_duties as d", "c.duty_id", "d.id")
            .select(["d.worker_id", "c.duty_id", "c.valid_until"])
            .where("c.digest", "=", credential_digest);
          const found = await query.executeTakeFirst();
          requireCondition(found, 401, "INVALID_CREDENTIAL");
          const w = await lock(tx, found.worker_id);
          const current = await query.executeTakeFirst();
          requireCondition(
            current && (!current.valid_until || current.valid_until > now().toISOString()),
            401,
            "INVALID_CREDENTIAL",
          );
          context.dutyId = current.duty_id;
          const denied = (await validate(tx, context, w)) ?? (await throttle(tx, w));
          if (denied) return denied;
          const accessToken = "pwt_" + randomHex(32);
          const expiresAt = new Date(
            Math.min(now().getTime() + tokenSeconds * 1000, Date.parse(w.expires_at)),
          ).toISOString();
          await tx
            .deleteFrom("worker_tokens")
            .where("credential_digest", "=", credential_digest)
            .where("expires_at", "<=", now().toISOString())
            .execute();
          await tx
            .insertInto("worker_tokens")
            .values({
              digest: await digest(accessToken),
              credential_digest,
              audience,
              expires_at: expiresAt,
            })
            .execute();
          return { accessToken, expiresAt };
        },
        false,
        input.credential,
      );
      if (result instanceof WorkerError) throw result;
      return result;
    },

    async authorize(
      input: Trace & {
        token: string;
        operation: string;
        projectId: string;
        taskId?: string;
        runId: string;
        limit?: number;
      },
    ) {
      return authenticated(input, async (tx, w, dutyId, context) => {
        const missing = new WorkerError(404, "NOT_FOUND");
        if (!input.projectId) return missing;
        const grant = await tx
          .selectFrom("worker_grants as g")
          .innerJoin("projects as p", "p.id", "g.project_id")
          .select("g.operation")
          .where("g.duty_id", "=", dutyId)
          .where("g.project_id", "=", input.projectId)
          .where("g.operation", "=", input.operation)
          .where("p.workspace_id", "=", w.workspace_id)
          .where("p.archived_at", "is", null)
          .where("p.deleted_at", "is", null)
          .executeTakeFirst();
        if (!grant) return missing;
        if (input.taskId !== undefined) {
          const task = await tx
            .selectFrom("worker_assignments as a")
            .innerJoin("tasks as t", "a.task_id", "t.id")
            .select("a.id")
            .where("a.duty_id", "=", dutyId)
            .where("a.project_id", "=", input.projectId)
            .where("a.state", "in", ["pending", "working", "waiting"])
            .where("t.workspace_id", "=", w.workspace_id)
            .where("t.id", "=", input.taskId)
            .where("t.project_id", "=", input.projectId)
            .where("t.assignee_id", "is not", null)
            .where("t.deleted_at", "is", null)
            .where("t.completed_at", "is", null)
            .where("t.triage_state", "in", ["none", "accepted"])
            .executeTakeFirst();
          if (!task) return missing;
        }
        // This probe is read-only. job() reserves capacity in the claim transaction.
        if (input.operation === "claim") {
          const used = await tx
            .selectFrom("worker_limits")
            .select("attempts")
            .where("bucket", "=", "day:" + w.id)
            .where("period", "=", now().toISOString().slice(0, 10))
            .executeTakeFirst();
          if (used && used.attempts >= dailyLimit) return limitError(true);
        }
        return { workerId: w.id, dutyId: dutyId, ownerId: context.ownerId! };
      });
    },

    async reject(input: Trace & { token?: string; code: string }) {
      const context: Audit = { runId: input.runId, traceparent: input.traceparent };
      return run(async (tx) => {
        if (input.token) await identify(tx, input.token, context);
        const invalidInput = input.code === "INVALID_INPUT" && !!context.workerId;
        await record(tx, "reject", context, invalidInput
          ? new WorkerError(400, "INVALID_INPUT")
          : new WorkerError(401, input.code === "INVALID_INPUT" ? "INVALID_WORKER_AUTH" : input.code));
        return !!context.workerId;
      });
    },
  };
}

export type WorkerService = ReturnType<typeof createWorkerService>;
