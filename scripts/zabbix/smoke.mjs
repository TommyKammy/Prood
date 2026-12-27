// node scripts/zabbix/smoke.mjs prood:local [sqlite|postgres]
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { limits } from "./limits.mjs";

const [image, driver = "sqlite"] = process.argv.slice(2);
assert(process.argv.length <= 4 && image && !image.startsWith("-") && ["sqlite", "postgres"].includes(driver));
const postgres = driver === "postgres";
const secret = () => randomBytes(32).toString("hex");
const network = "prood-zbx-" + secret().slice(0, 12);
const containers = [];
function docker(...args) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 150000 }).trim();
}
function run(alias, ...args) {
  const net = alias ? ["--network", network, "--network-alias", alias] : ["--network", "container:" + probe];
  const id = docker("run", "-d", ...net, ...args);
  containers.unshift(id);
  return id;
}
function exec(code) {
  return docker("exec", probe, "node", "--input-type=module", "-e", code);
}
function inject(values) {
  exec("import fs from 'node:fs';fs.writeFileSync('/tmp/new.json'," +
    JSON.stringify(JSON.stringify(values)) + ");fs.renameSync('/tmp/new.json','/tmp/fixture.json')");
}
const snapshot = () => JSON.parse(exec("console.log(await (await fetch('http://127.0.0.1:8081/snapshot')).text())"));
const messages = () => JSON.parse(exec("console.log(await (await fetch('http://receiver:8082/events')).text())"));
async function wait(label, test, seconds = 70) {
  for (let i = 0; i < seconds; i++) {
    if (test()) return;
    await delay(1000);
  }
  throw Error("Timed out: " + label);
}
const expected = [];
async function events(state, keys) {
  expected.push(...keys.map(k => state + " " + k));
  await wait(state + " " + keys, () => messages().length >= expected.length);
  assert.deepEqual(messages().sort(), [...expected].sort());
  console.log(driver, state, keys.join(", "));
}
const flags = env => Object.entries(env).flatMap(([k,v]) => ["-e", k + "=" + v]);
let probe;
const subnet = process.env.PROOD_SMOKE_SUBNET;
docker("network", "create", "--internal", ...(subnet ? ["--subnet", subnet] : []), network);
try {
  const dbEnv = { POSTGRES_USER: "zabbix", POSTGRES_PASSWORD: secret(), POSTGRES_DB: "zabbix" };
  const db = run("database", ...flags(dbEnv), "postgres:16-alpine");
  const zbx = flags({ ...dbEnv, DB_SERVER_HOST: "database" });
  const server = run("monitor", ...zbx, "-e", "ZBX_CACHEUPDATEFREQUENCY=5",
    "zabbix/zabbix-server-pgsql:alpine-7.0-latest");
  run("web", ...zbx, "-e", "ZBX_SERVER_HOST=monitor", "zabbix/zabbix-web-nginx-pgsql:alpine-7.0-latest");
  run("receiver", "-e", "PROOD_ISOLATED_ZABBIX=1", image, "node", "--input-type=module", "-e",
    readFileSync(new URL("receiver.mjs", import.meta.url), "utf8"));
  probe = run("probe", "-e", "PROOD_ISOLATED_ZABBIX=1", image, "node", "-e", "setInterval(()=>{},60000)");
  for (const name of ["probe.mjs", "limits.mjs", "configure.mjs"]) {
    docker("cp", fileURLToPath(new URL(name, import.meta.url)), probe + ":/tmp/" + name);
  }
  inject({});
  docker("exec", "-d", probe, "node", "/tmp/probe.mjs");
  const env = {
    PROOD_DB_DRIVER: driver, PROOD_AUTH_SECRET: secret(), PROOD_AI_ENCRYPTION_KEY: secret(),
    PROOD_BACKUP_PASSPHRASE: secret(), PROOD_BASE_URL: "http://127.0.0.1:3000",
    PROOD_ATTACHMENT_LOCAL_DIR: "/data/attachments", PROOD_SQLITE_PATH: "/data/prood.sqlite",
    PROOD_EMBEDDED_WORKER: String(!postgres), PROOD_WORKER_METRICS_PORT: "9091",
    PROOD_WORKER_METRICS_HOST: "127.0.0.1", HOST: "127.0.0.1", PORT: "3000",
  };
  if (postgres) {
    const password = secret();
    const pg = run("appdb", "-e", "POSTGRES_PASSWORD=" + password, "postgres:18-alpine");
    await wait("appdb", () => {
      try { return docker("exec", pg, "pg_isready", "-h", "127.0.0.1", "-U", "postgres").includes("accepting"); }
      catch { return false; }
    });
    env.DATABASE_URL = "postgres://postgres:" + password + "@appdb:5432/postgres";
  }
  const api = run(null, ...flags(env), "-e", "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics",
    "-e", "PROOD_OTEL_EXPORT_INTERVAL_MS=1000", image);
  await wait("API", () => snapshot().api === 1);
  const worker = postgres ? run(null, ...flags(env), image, "node", "apps/worker/dist/index.js") : api;
  const healthy = () => {
    const data = snapshot();
    return data.api && data.worker && data.collection && data.otlp;
  };
  await wait("Worker", healthy);
  exec("await (await fetch('http://127.0.0.1:3000/api/v1/monitoring-smoke')).text()");
  await wait("API OTLP", () => snapshot().requests > 0);
  console.log(docker("exec", server, "zabbix_server", "-V").split("\n")[0]);
  docker("exec", probe, "node", "/tmp/configure.mjs");
  const ids = JSON.parse(docker("exec", probe, "cat", "/tmp/items.json"));
  const query = sql => docker("exec", db, "psql", "-U", "zabbix", "-Atc", sql);
  await wait("all dependent items", () =>
    Number(query("SELECT count(DISTINCT itemid) FROM history_uint WHERE itemid IN (" +
      Object.values(ids).join(",") + ")")) === Object.keys(ids).length);
  assert.equal(query("SELECT max(value)>0 FROM history_uint WHERE itemid=" + ids.requests), "t");
  assert.equal(query("SELECT max(value)=1 FROM history_uint WHERE itemid=" + ids.otlp), "t");
  console.log(driver, "HTTP and OTLP ingested", Object.keys(ids).length, "items");
  const faults = {
    poll: 120, auditAge: 1800, auditFailure: 1, automationAge: 300,
    held: 1, deliveryFailure: 1, schedulesAge: 120, scheduleFailure: 1,
    emailAge: 300, emailFailure: 1, aiExpired: 1, aiFailure: 3,
    requests: 120, errors: 6,
  };
  const cases = [...Object.keys(limits).filter(key => Object.hasOwn(faults, key)), "http"];
  inject(faults);
  await events("problem", cases);
  inject({ loss: true });
  await events("problem", ["collection"]);
  await delay(5000);
  assert.equal(messages().length, expected.length);
  inject({ requests: 120, errors: 0 });
  await events("recovery", [...cases, "collection"]);
  inject({});
  docker("stop", "-t", "5", worker);
  const stopped = postgres ? ["worker", "collection"] : ["api", "worker", "collection"];
  await events("problem", stopped);
  docker("start", worker);
  await wait("restarted", healthy);
  await events("recovery", stopped);
  if (postgres) {
    docker("stop", "-t", "5", api);
    await events("problem", ["api"]);
    docker("start", api);
    await wait("API restarted", healthy);
    await events("recovery", ["api"]);
  }
  // Stop only the collector. The webhook must remain reachable during loss.
  exec("import fs from 'node:fs'; process.kill(Number(fs.readFileSync('/tmp/prood-probe.pid', 'utf8')))");
  await events("problem", ["missing"]);
  docker("exec", "-d", probe, "node", "/tmp/probe.mjs");
  await events("recovery", ["missing"]);
  await delay(5000);
  assert.deepEqual(messages().sort(), [...expected].sort());
  console.log(driver, "PASS", expected.length, "local webhook messages");
} finally {
  for (const id of containers) {
    try { docker("rm", "-fv", id); } catch { console.error("Cleanup failed", id); }
  }
  docker("network", "rm", network);
}
