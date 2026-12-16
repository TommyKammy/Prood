// Run two prebuilt Prood revisions against one disposable DB. No user DB,
// service configuration or running web server is reused.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { createPostgresSchema, dropPostgresSchema } from "@prood/persistence-postgres";

const [previousPath, driver] = process.argv.slice(2);
if (!previousPath || !["sqlite", "postgres"].includes(driver)) {
  throw Error("Usage: node scripts/verify-timelinekit-rollback.mjs <previous-build-root> sqlite|postgres");
}
const url = process.env.DATABASE_URL;
if (driver === "postgres" && !url) throw Error("Set DATABASE_URL to a test database");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const hash = (bytes, algorithm = "sha256", encoding = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding);

function inspect(root) {
  const vendor = join(root, "packages/vendor");
  const source = read(join(vendor, "timelinekit-UPSTREAM.json"));
  const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  const version = source.packages[0].version;
  const installed = join(root, "packages/features/task-timeline/node_modules/@timelinekit");
  const web = join(root, "apps/web");
  const outputs = Object.entries(read(join(web, "dist/metafile.json")).outputs);
  const chunks = new Map();
  const lazy = new Set();
  for (const name of ["core", "element"]) {
    const pkg = source.packages.find(p => p.name === "@timelinekit/" + name);
    assert.equal(pkg.version, version);
    const archive = readFileSync(join(vendor, pkg.tarball));
    assert.equal(archive.length, pkg.bytes);
    assert.equal(hash(archive), pkg.sha256);
    assert.ok(lock.includes("sha512-" + hash(archive, "sha512", "base64") +
      ", tarball: file:packages/vendor/" + pkg.tarball));
    const manifest = read(join(installed, name, "package.json"));
    assert.equal(manifest.version, version);
    if (name === "element") assert.equal(manifest.dependencies["@timelinekit/core"], version);
    const paths = outputs.filter(([path, output]) => path.endsWith(".js") &&
      Object.keys(output.inputs).some(input => input.includes(pkg.tarball + "/")));
    assert.ok(paths.length, "Rebuild the web client with " + pkg.tarball);
    for (const [path, output] of paths) {
      if (output.entryPoint?.endsWith("/element/dist/history.js")) lazy.add(path.slice("dist".length));
      chunks.set(path.slice("dist".length), hash(readFileSync(join(web, path))));
    }
  }
  return {
    version, server: join(root, "apps/server/dist/index.js"),
    chunks, lazy,
  };
}

const old = inspect(realpathSync(previousPath));
const current = inspect(resolve(import.meta.dirname, ".."));
assert.notEqual(old.version, current.version);
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = "http://127.0.0.1:" + port;
const dir = mkdtempSync(join(tmpdir(), "prood-rollback-"));
const schema = "rollback_" + randomBytes(10).toString("hex");
const env = {
  PATH: process.env.PATH, HOME: dir, HOST: "127.0.0.1", PORT: String(port),
  PROOD_BASE_URL: origin, PROOD_AUTH_SECRET: randomBytes(32).toString("hex"),
  PROOD_AI_ENCRYPTION_KEY: randomBytes(32).toString("hex"), PROOD_DB_DRIVER: driver,
  ...(driver === "sqlite" ? { PROOD_SQLITE_PATH: join(dir, "prood.sqlite") }
    : { DATABASE_URL: url, PROOD_PG_SCHEMA: schema }),
};
const email = "timeline-rollback@example.com", password = randomBytes(18).toString("hex");
const messages = ["更新前の投稿", "更新後の投稿", "切戻し後の投稿", "再適用後の投稿"];
let browser, created = false, workspace, project, task;

async function exercise(build, step, token) {
  const enableHistory = step === messages.length - 1 && build.lazy.size > 0;
  const child = spawn(process.execPath, [build.server], {
    cwd: dir, stdio: ["ignore", "pipe", "inherit"],
    env: enableHistory ? { ...env, PROOD_TIMELINE_NEWER: "1", PROOD_TIMELINE_SUMMARY: "1" } : env,
  });
  const exit = once(child, "exit");
  const ready = Promise.withResolvers();
  const timeout = setTimeout(() => ready.reject(Error("Server startup timed out")), 30000);
  let log = "";
  child.stdout.on("data", data => {
    log = (log + data).slice(-1024);
    if (log.includes("Prood server listening on " + origin)) ready.resolve();
  });
  let page;
  try {
    await Promise.race([ready.promise, exit.then(() => { throw Error("Server exited during startup"); })]);
    page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const post = async (path, data) => {
      const response = await page.request.post(origin + path, { headers: { origin }, data });
      assert.ok(response.ok(), path + " HTTP " + response.status());
      return response.json();
    };
    if (step === 0) await post("/api/v1/bootstrap/admin", { token, email, password, displayName: "RC Test" });
    await post("/api/auth/sign-in/email", { email, password });
    if (step === 0) {
      workspace = (await post("/api/v1/workspaces", { name: "RC Test", slug: "rctest" })).workspace.id;
      project = (await post("/api/v1/workspaces/" + workspace + "/projects",
        { name: "RC project", visibility: "workspace", kind: "general" })).project.id;
      task = (await post("/api/v1/projects/" + project + "/tasks", { title: "RC verification" })).task.id;
    }
    const loaded = new Map();
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      if (build.chunks.has(path)) loaded.set(path, response);
    });
    await page.goto(origin + "/?workspace=" + workspace + "&project=" + project + "&view=list");
    await page.locator('[data-task-row="' + task + '"] [data-list-open-task]').first().click();
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    const field = timeline.locator("textarea");
    await field.waitFor();
    for (const [path, digest] of build.chunks) {
      if (build.lazy.has(path)) {
        assert.ok(!loaded.has(path), "Unexpected lazy history request " + path);
        continue;
      }
      assert.ok(loaded.has(path), "Missing browser request " + path);
      assert.equal(hash(await loaded.get(path).body()), digest);
    }
    for (const body of messages.slice(0, step))
      await expect(timeline.getByText(body, { exact: true })).toHaveCount(1);
    await expect(timeline.locator("[part~=comment]")).toHaveCount(step);
    const recent = page.locator("[data-timeline-recent]");
    if (enableHistory) {
      await recent.click();
      await expect(page.getByRole("button", { name: new RegExp("^(Comments|コメント) " + step + "$") })).toBeVisible();
      for (const path of build.lazy) assert.equal(hash(await loaded.get(path).body()), build.chunks.get(path));
      await recent.click();
    } else {
      await expect(recent).toBeHidden();
    }
    await field.fill(messages[step]);
    await timeline.locator("[part~=submit-button]").click();
    await expect(field).toHaveValue("");
    await expect(timeline.getByText(messages[step], { exact: true })).toHaveCount(1);
    await expect(timeline.locator("[part~=comment]")).toHaveCount(step + 1);
    if (step === messages.length - 1) {
      await page.reload();
      await expect(timeline.locator("[part~=comment]")).toHaveCount(messages.length);
      for (const body of messages)
        await expect(timeline.getByText(body, { exact: true })).toHaveCount(1);
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ driver, step, version: build.version, loaded: [...loaded.keys()],
      previousComments: step, posted: true, verifiedComments: step + 1, browser: browser.version() }));
  } finally {
    clearTimeout(timeout);
    try {
      await page?.close();
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 15000);
      try { assert.equal((await exit)[0], 0, "Unclean server shutdown"); }
      finally { clearTimeout(kill); }
    }
  }
}

try {
  if (driver === "postgres") {
    await createPostgresSchema(url, schema);
    created = true;
  }
  const output = execFileSync(process.execPath, [old.server, "admin", "bootstrap-token"],
    { cwd: dir, env, encoding: "utf8", timeout: 30000 });
  const { token } = JSON.parse(output.trim().split("\n").at(-1));
  browser = await chromium.launch({ channel: "chrome" });
  for (const [step, build] of [old, current, old, current].entries()) await exercise(build, step, token);
} finally {
  try { await browser?.close(); }
  finally {
    rmSync(dir, { recursive: true, force: true });
    if (created) await dropPostgresSchema(url, schema);
  }
}
