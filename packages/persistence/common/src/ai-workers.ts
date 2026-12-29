import { sql, type Kysely, type Transaction } from "kysely";
import type { ProodDatabase } from "./schema.js";

const audience = "urn:prood:worker:v1";
const operations = ["list", "claim", "renew", "wait", "resume", "result", "release", "operations"];
type Tx = Transaction<ProodDatabase>;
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
  };
export interface WorkerOptions {
  now?: () => Date;
  checkCapacity?: () => Promise<void>;
  minuteLimit?: number;
  dailyLimit?: number;
  pageLimit?: number;
  registrationDays?: number;
  tokenSeconds?: number;
}

export class WorkerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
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

async function returnToHumans(tx: Tx, worker: Worker, reason: string, scope?: { dutyId: string; projectId: string }) {
  const duties = tx.selectFrom("worker_duties").select("id").where("worker_id", "=", worker.id);
  let q = tx
    .updateTable("worker_assignments")
    .where("duty_id", "in", duties)
    .where("state", "in", ["pending", "working", "waiting"]);
  if (scope) q = q.where("duty_id", "=", scope.dutyId).where("project_id", "=", scope.projectId);
  await q
    .set({ state: "returned", claim_id: null, expires_at: null, reason, version: sql<number>`version + 1` })
    .execute();
}

async function invalidate(tx: Tx, worker: Worker, reason: string) {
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

export function createWorkerService(db: Kysely<ProodDatabase>, options: WorkerOptions = {}) {
  const { now = () => new Date(), minuteLimit = 60, dailyLimit = 100, registrationDays = 90, pageLimit = 50, tokenSeconds = 900 } = options;
  for (const n of [registrationDays, minuteLimit, dailyLimit, pageLimit, tokenSeconds]) {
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
    const subject = userId ? ["user", userId] : workerId ? ["ai_worker", workerId] : null;
    const id = error
      ? await digest(JSON.stringify([time.slice(0, 16), ...(subject ? [...subject, operation, error.code] : [])]))
      : crypto.randomUUID();
    await conn
      .insertInto("worker_audit")
      .values({
        id, occurred_at: time, last_at: time, attempts: 1,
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
          outcome: error ? "denied" : "succeeded",
          code: error?.code,
        }),
      })
      .onConflict(conflict => conflict.column("id").doUpdateSet({
        attempts: sql<number>`worker_audit.attempts + 1`,
        last_at: sql<string>`CASE WHEN excluded.last_at > worker_audit.last_at THEN excluded.last_at ELSE worker_audit.last_at END`,
        occurred_at: sql<string>`CASE WHEN excluded.occurred_at < worker_audit.occurred_at THEN excluded.occurred_at ELSE worker_audit.occurred_at END`,
        run_id: sql<string>`CASE WHEN excluded.occurred_at < worker_audit.occurred_at THEN excluded.run_id ELSE worker_audit.run_id END`,
      }))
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
          if (secret) await db.transaction().execute((tx) => identify(tx, secret, context));
          throw new WorkerError(503, "AUDIT_BACKPRESSURE");
        }
      }
      return await db.transaction().execute(async (tx) => {
        const result = await fn(tx);
        await record(tx, operation, context, result instanceof WorkerError ? result : undefined);
        return result;
      });
    } catch (error) {
      if (error instanceof WorkerError) await record(db, operation, context, error);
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
        time > current && time - current <= registrationDays * 86400000 &&
        value.length <= 35 &&
        /^\d{4}-\d{2}-\d{2}T/.test(value) &&
        /(?:Z|[+-]\d\d:\d\d)$/.test(value),
      400,
      "INVALID_EXPIRY",
    );
    return new Date(time).toISOString();
  }

  async function throttle(tx: Tx, worker: Worker) {
    const bucket = "minute:" + worker.id;
    const period = now().toISOString().slice(0, 16);
    const row = await tx.selectFrom("worker_limits").selectAll().where("bucket", "=", bucket).executeTakeFirst();
    const attempts = row?.period === period ? row.attempts + 1 : 1;
    if (attempts > minuteLimit) return new WorkerError(429, "WORKER_RATE_LIMIT");
    await tx
      .insertInto("worker_limits")
      .values({ bucket, period, attempts })
      .onConflict((oc) => oc.column("bucket").doUpdateSet({ period, attempts }))
      .execute();
    return undefined;
  }

  return {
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
          requireCondition(input.backupId !== input.ownerId && (await member(tx, input.workspaceId, input.backupId)));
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

    async grant(input: Actor & { dutyId: string; projectId: string; operations: string[]; expectedVersion: number }) {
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
        if (old.some((r) => !input.operations.includes(r.operation)))
          await returnToHumans(tx, w, "permission_revoked", input);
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

    async extend(input: Actor & { workerId: string; ownerId: string; expiresAt: string; expectedVersion: number }) {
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

    async stop(input: Actor & { workerIds: string[]; reason: string; cli?: boolean }) {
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
          requireCondition(Array.isArray(input.workerIds) && input.workerIds.length > 0, 400, "INVALID_INPUT");
          const isAdmin = input.cli === true || (await member(tx, input.workspaceId, input.userId))?.role === "admin";
          for (const id of Array.from(new Set(input.workerIds)).sort()) {
            const w = await lock(tx, id, input.workspaceId);
            context.workerId = w.id;
            context.ownerId = await responsible(tx, w);
            requireCondition(isAdmin || (context.ownerId && context.ownerId === input.userId));
            if (w.status !== "suspended") await invalidate(tx, w, "stopped");
            if (input.workerIds.length > 1) await record(tx, "stop_member", { ...context, workerIds: undefined });
          }
          return { stopped: true };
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
          const missing = new WorkerError(404, "NOT_FOUND");
          if (!known || !input.projectId) return missing;
          const grant = await tx
            .selectFrom("worker_grants as g")
            .innerJoin("projects as p", "p.id", "g.project_id")
            .select("g.operation")
            .where("g.duty_id", "=", current.duty_id)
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
              .where("a.duty_id", "=", current.duty_id)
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
          // 37-C must consume this budget in the successful claim transaction only.
          if (input.operation === "claim") {
            const used = await tx
              .selectFrom("worker_limits")
              .select("attempts")
              .where("bucket", "=", "day:" + w.id)
              .where("period", "=", time.slice(0, 10))
              .executeTakeFirst();
            if (used && used.attempts >= dailyLimit) return new WorkerError(429, "WORKER_DAILY_LIMIT");
          }
          return { workerId: w.id, dutyId: current.duty_id, ownerId: context.ownerId! };
        },
        false,
        input.token,
      );
      if (result instanceof WorkerError) throw result;
      return result;
    },

    async reject(input: Trace & { token?: string; code: string }) {
      const context: Audit = { runId: input.runId, traceparent: input.traceparent };
      await db.transaction().execute(async (tx) => {
        if (input.token) await identify(tx, input.token, context);
        await record(tx, "reject", context, new WorkerError(401, input.code));
      });
    },
  };
}

export type WorkerService = ReturnType<typeof createWorkerService>;
