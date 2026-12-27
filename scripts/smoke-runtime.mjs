// node --experimental-strip-types scripts/smoke-runtime.mjs <image>
// Only the client uses the checkout. Server, CLI and worker run in disposable
// containers without bind mounts or access to the developer's databases.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
    if (postgres) {
      const password = key();
      const db = run("--network-alias", "db", "-e", "POSTGRES_PASSWORD=" + password, "postgres:16-alpine");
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
    const shell = html.match(/src="(\/assets\/shell-[^"]+\.js)"/)?.[1];
    assert(shell && (await fetch(baseURL + shell)).ok);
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
    console.log(driver, "OK: shell, worker, admin, login, OAuth, MCP whoami, encrypted backup");
  } finally {
    if (containers.length) docker("rm", "-fv", ...containers);
    docker("network", "rm", network);
  }
}

await smoke("sqlite");
await smoke("postgres");
