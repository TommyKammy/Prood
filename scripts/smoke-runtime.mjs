// node --experimental-strip-types scripts/smoke-runtime.mjs <image>
// Only the client uses the checkout. Server, CLI and worker run in disposable
// containers without bind mounts or access to the developer's databases.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  api, issueMcpToken, connectMcp, callMcpTool, signInWithJar,
} from "../tests/e2e/helpers.ts";

const image = process.argv[2];
assert(image && !image.startsWith("-"), "Pass the built image tag");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 120000 }).trim();
const key = () => randomBytes(32).toString("hex");
async function waitFor(probe, message) {
  for (let i = 0; i < 80; i++) {
    if (await probe()) return;
    await delay(250);
  }
  throw new Error(message);
}

async function smoke(driver) {
  const postgres = driver === "postgres";
  const network = "prood-test-" + randomBytes(6).toString("hex");
  const containers = [];
  function run(...args) {
    const id = docker("run", "-d", "--network", network, ...args);
    containers.push(id);
    return id;
  }
  docker("network", "create", network);
  try {
    const env = {
      PROOD_DB_DRIVER: driver, PROOD_AUTH_SECRET: key(), PROOD_AI_ENCRYPTION_KEY: key(),
      PROOD_BACKUP_PASSPHRASE: key(), PROOD_EMBEDDED_WORKER: String(!postgres),
      PROOD_ATTACHMENT_LOCAL_DIR: "/data/attachments", PROOD_SQLITE_PATH: "/data/prood.sqlite",
    };
    let db;
    if (postgres) {
      const password = key();
      db = run("--network-alias", "db", "-e", "POSTGRES_PASSWORD=" + password, "postgres:16-alpine");
      await waitFor(() => {
        try { return docker("exec", db, "pg_isready", "-h", "127.0.0.1", "-U", "postgres").includes("accepting"); }
        catch { return false; }
      }, "PostgreSQL did not start");
      env.DATABASE_URL = "postgres://postgres:" + password + "@db:5432/postgres";
    }

    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    socket.close();
    await once(socket, "close");
    const baseURL = "http://127.0.0.1:" + port;
    env.PROOD_BASE_URL = baseURL;
    env.PROOD_MAINTENANCE_AUDIT_DIR = "/backups/audit";
    const flags = Object.entries(env).flatMap(([k, v]) => ["-e", k + "=" + v]);
    const server = run(...flags, "-e", "HOST=0.0.0.0", "-p", "127.0.0.1:" + port + ":3000", image);
    const cli = (...args) => JSON.parse(docker("exec", server, "node", "apps/server/dist/index.js", ...args).split("\n").at(-1));
    await waitFor(async () => {
      try {
        const res = await fetch(baseURL + "/healthz", { signal: AbortSignal.timeout(1000) });
        return res.ok && (await res.json()).dbDriver === driver;
      } catch { return false; }
    }, "Server did not start");
    const worker = postgres ? run(...flags, image, "node", "apps/worker/dist/index.js") : server;
    await waitFor(() => docker("logs", worker).includes("[prood-worker]"), "No worker startup log");
    const html = await (await fetch(baseURL)).text();
    const markers = [env.PROOD_AUTH_SECRET, env.PROOD_AI_ENCRYPTION_KEY, env.PROOD_BACKUP_PASSPHRASE];
    const checkOutput = text => {
      if (markers.some(marker => text.includes(marker))) throw new Error("Runtime marker in public output");
    };
    for (const marker of markers) {
      assert.ok(marker);
      assert.throws(() => checkOutput("prefix " + marker + " suffix"), /Runtime marker/);
    }
    checkOutput(html);
    const error = await fetch(baseURL + "/api/v1/me");
    assert.equal(error.status, 401);
    checkOutput(await error.text());
    const shell = html.match(/src="(\/assets\/shell-[^"]+\.js)"/)?.[1];
    assert(shell);
    const bundle = await fetch(baseURL + shell);
    assert.equal(bundle.status, 200);
    checkOutput(await bundle.text());
    assert.equal(error.headers.get("x-app-version"), shell);
    const email = "smoke@example.com", password = key();
    const { token } = cli("admin", "bootstrap-token");
    const admin = await api(baseURL, "/api/v1/bootstrap/admin", {
      method: "POST", json: { token, email, displayName: "Smoke", password },
    });
    assert.equal(admin.status, 201);
    const jar = await signInWithJar(baseURL, email, password);
    const operator = (await api(baseURL, "/api/v1/me", { jar })).data.user;
    assert.equal(operator.email, email);
    const { accessToken, clientId } = await issueMcpToken(baseURL, jar);
    cli("admin", "mcp-control", "grant", clientId, "--actor-id", operator.id);
    const client = await connectMcp(baseURL, accessToken);
    try {
      assert.equal((await callMcpTool(client, "whoami", {})).email, email);
    } finally { await client.close(); }
    docker("exec", server, "mkdir", "-m", "700", env.PROOD_MAINTENANCE_AUDIT_DIR);
    const result = cli("backup", driver, "--output", "/backups/smoke.bak", "--actor-id", operator.id);
    const audit = docker("exec", server, "node", "-e", `
      const fs = require("node:fs"), dir = process.env.PROOD_MAINTENANCE_AUDIT_DIR;
      const [file] = fs.readdirSync(dir);
      console.log(fs.readFileSync(dir + "/" + file, "utf8").trim());
    `);
    const outcome = JSON.parse(audit.split("\n").at(-1));
    assert.equal(outcome.command, "backup." + driver);
    assert.equal(outcome.actor, operator.id);
    assert.equal(outcome.result, "succeeded");
    assert(result.backedUp && result.encrypted);
    docker("exec", server, "test", "-s", "/backups/smoke.bak");
    assert.equal(docker("inspect", "-f", "{{.State.Running}}", worker), "true");
    cli("admin", "mcp-control", "revoke", clientId, "--actor-id", operator.id);
    // Rehearse on a separate target. Never point the offline CLI at the live DB.
    if (postgres) docker("exec", db, "createdb", "-U", "postgres", "restored");
    const target = postgres ? "DATABASE_URL=" + env.DATABASE_URL.replace(/postgres$/, "restored")
      : "PROOD_SQLITE_PATH=/data/restored.sqlite";
    const offline = (...args) => docker("exec", "-e", target, server, "node", ...args);
    const restore = (...args) => JSON.parse(offline("apps/server/dist/index.js", "restore", ...args,
      "--actor-id", operator.id).split("\n").at(-1));
    assert.equal(restore(driver, "--input", "/backups/smoke.bak", "--no-finalize").finalized, false);
    for (const app of ["server", "worker"]) {
      offline("--input-type=module", "-e", `
        import { spawnSync } from "node:child_process";
        const result = spawnSync("node", ["apps/${app}/dist/index.js"], { timeout: 10000, encoding: "utf8" });
        if (!result.status || !/Recovery pending/.test(result.stderr + result.stdout))
          throw new Error("${app} startup did not refuse pending restore: " + result.stderr);
      `);
    }
    docker("exec", server, "node", "--input-type=module", "-e", `
      import { selectWorkerDatabaseClient, exportRecovery } from "./apps/worker/dist/index.js";
      const source = selectWorkerDatabaseClient();
      try { await exportRecovery(source); } finally { await source.close(); }
    `);
    assert.equal(restore("finalize").restored, true);
    offline("--input-type=module", "-e", `
      import { selectWorkerDatabaseClient } from "./apps/worker/dist/index.js";
      const db = selectWorkerDatabaseClient();
      try {
        await db.kysely.selectFrom("recovery_permit").select("singleton").executeTakeFirstOrThrow();
        for (const table of ["auth_session", "oauthAccessToken", "oauthRefreshToken"]) {
          if (await db.kysely.selectFrom(table).select("id").executeTakeFirst()) throw new Error(table);
        }
      } finally { await db.close(); }
    `);
    // Keep credentials off argv and exercise the actual auth adapters after recovery.
    execFileSync("docker", ["exec", "-i", "-e", target, "-e", "PORT=3101", "-e",
      "PROOD_EMBEDDED_WORKER=false", server, "node", "--input-type=module", "-e", `
      import { spawn } from "node:child_process";
      import { readFileSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      const { token, cookie } = JSON.parse(readFileSync(0, "utf8"));
      const child = spawn("node", ["apps/server/dist/index.js"], { stdio: "ignore" });
      const url = "http://127.0.0.1:3101";
      try {
        for (let i = 0; i < 80; i++) {
          if ((await fetch(url + "/healthz").catch(() => null))?.ok) break;
          await delay(250);
        }
        const me = await fetch(url + "/api/v1/me", { headers: { cookie } });
        if (me.status !== 401) throw new Error("old cookie response " + me.status);
        const mcp = await fetch(url + "/mcp", { method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
        if (mcp.status !== 401) throw new Error("old MCP response " + mcp.status);
      } finally { child.kill(); }
    `], { input: JSON.stringify({ token: accessToken, cookie: jar.toHeader() }), timeout: 45000 });
    for (const id of new Set([server, worker])) {
      const logs = spawnSync("docker", ["logs", id], { encoding: "utf8", timeout: 30000 });
      assert.equal(logs.status, 0);
      checkOutput(logs.stdout + logs.stderr);
    }
    console.log(driver, "OK: shell, worker, admin, login, OAuth, MCP whoami, encrypted backup, guarded restore, old cookie and token rejected");
  } finally {
    if (containers.length) docker("rm", "-fv", ...containers);
    docker("network", "rm", network);
  }
}

await smoke("sqlite");
await smoke("postgres");
