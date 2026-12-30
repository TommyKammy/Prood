import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

type Fixture = Awaited<ReturnType<typeof setup>>;
const pg = process.env.PROOD_TEST_DB === "postgres";
const raw = <T = unknown>(db: Fixture["sql"], sql: string) => db.executeQuery<T>({
  sql, parameters: [], query: { kind: "RawNode", sqlFragments: [sql], parameters: [] },
  queryId: { queryId: "worker-contention" },
});
const stop = (f: Fixture) => f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "maintenance" });

async function withWriter<T>(f: Fixture, fn: () => T | Promise<T>, release = true) {
  const file = (await raw<{file: string}>(f.sql, "PRAGMA database_list")).rows[0]!.file;
  await raw(f.sql, "PRAGMA busy_timeout = 0");
  const child = spawn(process.execPath, ["-e", `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("ready");
    process.stdin.once("data", () => { db.exec("ROLLBACK"); db.close(); process.exit(); });
    process.stdin.once("end", () => process.exit());
  `, file], {stdio: ["pipe", "pipe", "ignore"]});
  const exited = once(child, "exit");
  try {
    await Promise.race([once(child.stdout, "data"), exited.then(() => { throw Error("writer exited"); })]);
    const timer = release ? setTimeout(() => child.stdin.end("release"), 35) : undefined;
    try { return await fn(); } finally { clearTimeout(timer); }
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end("release");
    await exited;
    await raw(f.sql, "PRAGMA busy_timeout = 5000");
  }
}

it.skipIf(pg)("37-G retries worker requests while another process holds the SQLite writer", async () => {
  const f = await setup();
  const a = await f.job();
  const response = await withWriter(f, () => a.send("claim"));
  expect(response.status).toBe(200);
  const { claimId } = await response.json();
  expect((await withWriter(f, () => a.send("renew", { claimId }))).status).toBe(200);
  expect((await withWriter(f, () => a.send("result", { claimId, summary: "Draft" }))).status).toBe(200);
  await withWriter(f, () => f.service.list(f.actor));
  expect((await withWriter(f, () => f.results(a.id))).status).toBe(200);
  await withWriter(f, () => stop(f));
  expect((await f.state(a.assignmentId)).state).toBe("review");
});

it.skipIf(pg)("37-G exhausts SQLite retries without partial changes", async () => {
  const f = await setup();
  const a = await f.job();
  const before = await f.state(a.assignmentId);
  const response = await withWriter(f, () => a.send("claim"), false);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({retryable: true});
  expect(await f.state(a.assignmentId)).toEqual(before);
  expect((await a.send("claim")).status).toBe(200);
});

it.skipIf(!pg)("37-G retries a rolled-back stop exactly once including audit and versions", async () => {
  const f = await setup();
  const a = await f.job();
  const before = await f.state(a.assignmentId);
  await raw(f.sql, "CREATE SEQUENCE stop_attempt");
  await raw(f.sql, `CREATE FUNCTION conflict_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF nextval('stop_attempt') = 1 THEN RAISE EXCEPTION 'retry' USING ERRCODE = '40001'; END IF;
    RETURN NEW; END $$`);
  await raw(f.sql, "CREATE TRIGGER retry_stop BEFORE INSERT ON worker_audit FOR EACH ROW WHEN (NEW.operation = 'stop') EXECUTE FUNCTION conflict_once()");
  await stop(f);
  expect((await raw(f.sql,"SELECT last_value::int AS attempts FROM stop_attempt")).rows).toEqual([{attempts: 2}]);
  expect(await f.state(a.assignmentId)).toMatchObject({state: "returned", version: before.version + 1});
  expect(await f.sql.selectFrom("worker_audit").select("id").where("operation","=","stop").execute()).toHaveLength(1);
});

it("37-G continues recovery after one worker fails and reports it at the end", async () => {
  const f = await setup();
  await f.service.register({...f.registration, displayName: "Second"});
  const workers = () => f.sql.selectFrom("ai_workers").select(["id","status"]).orderBy("id").execute();
  const first = (await workers())[0]!.id;
  if (pg) {
    await raw(f.sql, "CREATE FUNCTION fail_one() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$");
    await raw(f.sql, `CREATE TRIGGER fail_recovery BEFORE UPDATE ON ai_workers FOR EACH ROW WHEN (OLD.id = '${first}') EXECUTE FUNCTION fail_one()`);
  } else {
    await raw(f.sql, `CREATE TRIGGER fail_recovery BEFORE UPDATE ON ai_workers WHEN OLD.id = '${first}' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  }
  f.advance(3600001);
  const failure = await f.service.recoverJobs().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors.map(e => e.message)).toEqual(["Assignment recovery failed for worker " + first]);
  expect((await workers()).map(w => w.status)).toEqual(["active","suspended"]);
});

// Hold the last task until one operation owns the first and the other is
// demonstrably queued behind it. The gate is a third, independent connection.
async function waiter(tx: Fixture["sql"], blocker: number) {
  for (let i = 0; i < 150; i++) {
    const { rows } = await raw<{pid: number}>(tx, `
      SELECT pid FROM pg_locks WHERE NOT granted AND ${blocker} = ANY(pg_blocking_pids(pid)) LIMIT 1`);
    if (rows[0]) return rows[0].pid;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error("Expected a blocked transaction");
}

for (const action of ["stop", "revoke", "recover"]) {
  for (const humanFirst of [false, true]) {
    it.skipIf(!pg)(`37-G serializes ${action} with bulk completion (human first: ${humanFirst})`, async () => {
      const f = await setup();
      const jobs = [await f.job(), await f.job()];
      for (const job of jobs)
        expect((await job.send("claim", {}, "claim-" + job.id)).status).toBe(200);
      const ids = jobs.map(j => j.id).sort();
      f.advance(6000);
      const worker = async () => {
        if (action === "stop") return stop(f);
        if (action === "recover") return f.service.recoverJobs();
        return f.service.grant({
          ...f.actor, dutyId: f.worker.duties[0]!.id, projectId: f.project.id, operations: [], expectedVersion: 2,
        });
      };
      const human = async () => {
        const result = await f.work.bulkEditTasks(f.admin, f.project.id, {
          action: "complete", taskIds: [...ids].reverse(), expectedVersions: Object.fromEntries(ids.map(id => [id, 1])),
        });
        expect(result.ok).toBe(true);
      };
      const attempts: Promise<unknown>[] = [];
      try {
        await f.sql.transaction().execute(async tx => {
          await tx.selectFrom("tasks").select("id").where("id", "=", ids[1]!).forUpdate().executeTakeFirstOrThrow();
          const gate = (await raw<{pid: number}>(tx, "SELECT pg_backend_pid() AS pid")).rows[0]!;
          attempts.push(humanFirst ? human() : worker());
          const first = await waiter(tx, gate.pid);
          attempts.push(humanFirst ? worker() : human());
          await waiter(tx, first);
        });
      } finally {
        await Promise.all(attempts);
      }
      for (const job of jobs) {
        expect(await f.state(job.assignmentId)).toMatchObject({
          state: humanFirst ? "closed" : "returned", claim_id: null, version: 3,
        });
      }
      const tasks = await f.sql.selectFrom("tasks").select(["version", "completed_at"]).where("id","in",ids).execute();
      expect(tasks.filter(t => t.version === 2 && t.completed_at)).toHaveLength(2);
    });
  }
}

it.skipIf(!pg)("37-G recovers an expired lease while another task of the same worker is locked", async () => {
  const f = await setup();
  const expired = await f.job();
  const current = await f.job();
  expect((await expired.send("claim")).status).toBe(200);
  f.advance(6000);
  expect((await current.send("claim", {}, "current")).status).toBe(200);
  let recovery: Promise<void> | undefined;
  try {
    await f.sql.transaction().execute(async tx => {
      await tx.selectFrom("tasks").select("id").where("id", "=", current.id).forUpdate().executeTakeFirstOrThrow();
      const { pid } = (await raw<{pid: number}>(tx, "SELECT pg_backend_pid() AS pid")).rows[0]!;
      let done = false;
      recovery = f.service.recoverJobs();
      void recovery.then(() => { done = true; }, () => { done = true; });
      for (let i = 0; !done && i < 200; i++) {
        const blocked = await raw(tx, `SELECT pid FROM pg_locks WHERE NOT granted AND ${pid} = ANY(pg_blocking_pids(pid))`);
        expect(blocked.rows).toHaveLength(0);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(done).toBe(true);
    });
  } finally {
    await recovery;
  }
  expect((await f.state(expired.assignmentId)).state).toBe("returned");
  expect((await f.state(current.assignmentId)).state).toBe("working");
});
