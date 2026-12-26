// Exercise the distribution Compose files with disposable DBs and the CI image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const image = process.argv[2];
assert(image && !image.startsWith("-"), "Pass the built image tag");
const secret = () => randomBytes(32).toString("hex");

function smoke(driver, services) {
  const project = "prood-smoke-" + randomBytes(8).toString("hex");
  const dir = mkdtempSync(join(tmpdir(), project));
  const override = join(dir, "image.json");
  const key = join(dir, "backup.key");
  const password = secret();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST,
    PORT: "127.0.0.1:0", PROOD_BASE_URL: "http://127.0.0.1:3000",
    PROOD_AUTH_SECRET: secret(), PROOD_HOST_BACKUP_KEY_PATH: key,
    POSTGRES_PASSWORD: password, DATABASE_URL: "postgres://prood:" + password + "@postgres:5432/prood",
  };
  function compose(...args) {
    return execFileSync("docker", [
      "compose", "--env-file", "/dev/null", "-p", project,
      "-f", "deploy/" + driver + "/docker-compose.yml", "-f", override, ...args,
    ], { env, encoding: "utf8", timeout: 150000 });
  }
  try {
    writeFileSync(key, randomBytes(32), { mode: 0o600 });
    writeFileSync(override, JSON.stringify({
      services: Object.fromEntries(services.map(name => [name, { image }])),
    }));
    const config = JSON.parse(compose("config", "--format", "json"));
    for (const name of services) assert.equal(config.services[name].environment.NODE_ENV, "production");
    try {
      compose("up", "-d", "--no-build", "--wait", "--wait-timeout", "100");
      console.log(driver, "Compose services healthy");
    } finally {
      compose("down", "-v", "--timeout", "5");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

smoke("sqlite", ["prood"]);
smoke("postgres", ["prood-server", "prood-worker"]);
