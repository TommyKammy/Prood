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
  await expect(f.service.recoverJobs()).rejects.toBeInstanceOf(AggregateError);
  expect((await workers()).map(w => w.status)).toEqual(["active","suspended"]);
});
