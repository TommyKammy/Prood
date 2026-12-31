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
import { createPostgresDatabase, createPostgresSchema, dropPostgresSchema } from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";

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
  const core = source.packages.find(p => p.name === "@timelinekit/core");
  assert.equal(read(join(root, "package.json")).pnpm.overrides["@timelinekit/core"],
    "file:./packages/vendor/" + core.tarball);
  const resolvedCore = realpathSync(join(installed, "core"));
  for (const consumer of [root, join(root, "packages/application"), join(root, "packages/contracts")]) {
    assert.equal(realpathSync(join(consumer, "node_modules/@timelinekit/core")), resolvedCore);
  }
  assert.equal(realpathSync(join(realpathSync(join(installed, "element")), "../core")), resolvedCore);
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
    assert.equal(manifest.license, "MIT");
    const verifyExport = value => {
      if (typeof value === "string") readFileSync(join(installed, name, value));
      else Object.values(value).forEach(verifyExport);
    };
    verifyExport(manifest.exports);
    if (name === "element") assert.equal(manifest.dependencies["@timelinekit/core"], version);
    const paths = outputs.filter(([path, output]) => path.endsWith(".js") &&
      Object.keys(output.inputs).some(input => input.includes(pkg.tarball + "/")));
    assert.ok(paths.length, "Rebuild the web client with " + pkg.tarball);
    for (const [path, output] of paths) {
      if (/\/(history|navigation|bookmark)\.js$/.test(output.entryPoint ?? "")) lazy.add(path.slice("dist".length));
      chunks.set(path.slice("dist".length), hash(readFileSync(join(web, path))));
    }
  }
  return {
    version, server: join(root, "apps/server/dist/index.js"),
    chunks, lazy, dist: join(web, "dist"),
  };
}

const old = inspect(realpathSync(previousPath));
const current = inspect(resolve(import.meta.dirname, ".."));
assert.ok(["0.4.0", "0.5.0-rc.1", "0.5.0"].includes(old.version));
assert.equal(current.version, "0.5.1");
const legacy = old.version === "0.4.0";
assert.equal(current.lazy.size, 3, "Expected separate history, navigation and bookmark entries");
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
const viewerEmail = "timeline-reader@example.com";
const messages = ["更新前の投稿", "更新後の投稿", "切戻し後の投稿", "再適用後の投稿"];
let browser, created = false, workspace, project, task, savedTarget;

async function exercise(build, step, token) {
  // Start with default flags, then exercise the same saved bookmark on both 0.5 builds.
  const supportsBookmarks = step > 0 && (build === current || !legacy);
  const enableHistory = supportsBookmarks && step >= 2;
  const child = spawn(process.execPath, [build.server], {
    cwd: dir, stdio: ["ignore", "pipe", "inherit"],
    env: supportsBookmarks ? {
      ...env, PROOD_TIMELINE_BOOKMARK: "1", PROOD_TIMELINE_NAVIGATION: "1",
      ...(enableHistory && { PROOD_TIMELINE_NEWER: "1", PROOD_TIMELINE_SUMMARY: "1" }),
    } : env,
  });
  const exit = once(child, "exit");
  const ready = Promise.withResolvers();
  const timeout = setTimeout(() => ready.reject(Error("Server startup timed out")), 30000);
  let log = "";
  child.stdout.on("data", data => {
    log = (log + data).slice(-1024);
    if (log.includes("Prood server listening on " + origin)) ready.resolve();
  });
  let page, viewer;
  try {
    await Promise.race([ready.promise, exit.then(() => { throw Error("Server exited during startup"); })]);
    const db = driver === "sqlite" ? createSqliteDatabase({ filePath: env.PROOD_SQLITE_PATH })
      : createPostgresDatabase({ connectionString: url, schema });
    let schemaVersion;
    try {
      schemaVersion = (await db.getAppliedMigrationVersions()).at(-1);
      assert.equal(schemaVersion, step === 0 && legacy ? 58 : 59);
      // Check the saved row even during v0.4.0, which has no bookmark API.
      if (schemaVersion === 59) {
        const rows = await db.kysely.selectFrom("task_timeline_bookmarks")
          .select(["workspace_id", "task_id", "comment_id", "projection_version", "revision"]).execute();
        assert.deepEqual(rows, step < 2 ? [] : [{
          workspace_id: workspace, task_id: task, comment_id: savedTarget.entryId,
          projection_version: savedTarget.projectionVersion, revision: 1,
        }]);
      }
    } finally { await db.close(); }
    page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const post = async (path, data, client = page) => {
      const response = await client.request.post(origin + path, { headers: { origin }, data });
      assert.ok(response.ok(), path + " HTTP " + response.status());
      return response.json();
    };
    if (step === 0) await post("/api/v1/bootstrap/admin", { token, email, password, displayName: "Rollback Test" });
    await post("/api/auth/sign-in/email", { email, password });
    if (step === 0) {
      workspace = (await post("/api/v1/workspaces", { name: "Rollback Test", slug: "rollback" })).workspace.id;
      project = (await post("/api/v1/workspaces/" + workspace + "/projects",
        { name: "Rollback project", visibility: "workspace", kind: "general" })).project.id;
      task = (await post("/api/v1/projects/" + project + "/tasks", { title: "Rollback verification", idempotencyKey: randomBytes(16).toString("hex") })).task.id;
    }
    // A separate browser context keeps the reader's permissions independent
    // of the writer's login through all four server restarts.
    viewer = await browser.newPage();
    viewer.on("pageerror", error => errors.push(error.message));
    if (step === 0) {
      const { token } = await post("/api/v1/workspaces/" + workspace + "/invitations",
        { email: viewerEmail, role: "viewer" });
      await post("/api/v1/invitations/accept", { token, displayName: "Rollback Reader", password }, viewer);
    }
    await post("/api/auth/sign-in/email", { email: viewerEmail, password }, viewer);
    const timelinePath = origin + "/api/v1/tasks/" + task + "/timeline";
    const scope = "?workspaceId=" + workspace;
    const readerPage = await viewer.request.get(timelinePath + scope);
    assert.equal(readerPage.status(), 200);
    assert.deepEqual((await readerPage.json()).page.capabilities, { commentAudiences: [], maxCommentBytes: 0 });
    const denied = await viewer.request.post(timelinePath + "/comments" + scope, {
      headers: { origin },
      data: { submissionId: "reader_" + step, audience: "participants",
        body: { format: "plain", text: "Read-only viewer" } },
    });
    assert.equal(denied.status(), 403);

    const loaded = new Map();
    const bookmarkTraffic = [];
    const scripts = [];
    let verifiedScripts = 0;
    const verifyScripts = async () => {
      for (const response of scripts.splice(0)) {
        const path = new URL(response.url()).pathname;
        assert.match(path, /^\/(assets|chunks)\/[\w-]+\.js$/);
        if (!supportsBookmarks) assert.doesNotMatch(path, /\/bookmark-/);
        assert.equal(hash(await response.body()), hash(readFileSync(join(build.dist, path))), path);
        verifiedScripts++;
      }
    };
    for (const client of [page, viewer]) {
      client.on("response", response => {
        if (response.request().resourceType() === "script") scripts.push(response);
      });
      client.on("request", request => {
        if (request.url().startsWith(timelinePath + "/bookmark?")) bookmarkTraffic.push(request.method());
      });
    }
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      if (build.chunks.has(path)) loaded.set(path, response);
    });
    const openTask = async client => {
      await client.goto(origin + "/?workspace=" + workspace + "&project=" + project + "&view=list");
      await client.locator('[data-task-row="' + task + '"] [data-list-open-task]').first().click();
    };
    await openTask(page);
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
      const bucket = page.getByRole("button", { name: new RegExp("^(Comments|コメント) " + step + "$") });
      await expect(bucket).toBeVisible();
      const tools = page.locator("[data-timeline-bookmark]");
      const resume = tools.getByRole("button", { name: /Resume bookmark|しおりから再開/ });
      const draft = "Draft after reapplying";
      await field.fill(draft);
      await resume.press("Enter");
      await expect(tools).toContainText(/Resumed|再開しました/);
      await expect(timeline.locator("[part~=comment]").first()).toContainText(messages[0]);
      await expect(timeline.locator("[part~=entry]").first()).toBeFocused();
      await page.locator("[data-timeline-restore]").press("Enter");
      await expect(resume).toBeFocused();
      await expect(field).toHaveValue(draft);
      await expect(timeline.locator("[part~=comment]").first()).toContainText(messages[step - 1]);
      for (const path of build.lazy) assert.equal(hash(await loaded.get(path).body()), build.chunks.get(path));
      await bucket.click();
      const first = timeline.locator("[part~=comment]").first();
      await expect(first).toContainText(messages[0]);
      await timeline.getByRole("button", { name: /Show newer activity|この後の履歴/ }).click();
      await expect(first).toContainText(messages[step - 1]);
      await page.locator("[data-timeline-restore]").click();
      await expect(page.locator("[data-discussion=comments]")).toHaveAttribute("aria-pressed", "true");
      await expect(timeline.locator("[part~=comment]")).toHaveCount(step);
      await recent.click();
    } else {
      await expect(recent).toBeHidden();
    }
    if (step === 1) {
      await timeline.getByRole("button", { name: /Bookmark here|ここにしおり/ }).first().click();
      await expect(page.locator("[data-timeline-bookmark]")).toContainText(/Saved|保存しました/);
    } else if (!supportsBookmarks) {
      const bar = page.locator("[data-timeline-bookmark]");
      if (legacy) await expect(bar).toHaveCount(0);
      else await expect(bar).toBeHidden();
    }
    await field.fill(messages[step]);
    await timeline.locator("[part~=submit-button]").click();
    await expect(field).toHaveValue("");
    await expect(timeline.getByText(messages[step], { exact: true })).toHaveCount(1);
    await expect(timeline.locator("[part~=comment]")).toHaveCount(step + 1);
    await verifyScripts();
    await page.reload();
    await expect(field).toBeVisible();
    await openTask(viewer);
    const readOnly = viewer.locator("aside[data-task-pane] timeline-kit");
    const result = await viewer.request.get(timelinePath + scope);
    assert.equal(result.status(), 200);
    const comment = (await result.json()).page.entries.find(entry => entry.family === "comment");
    assert.ok(comment?.id);
    const deniedEdit = await viewer.request.patch(origin + "/api/v1/tasks/" + task + "/comments/" + comment.id + scope, {
      headers: { origin }, data: { body: "Viewer edit", expectedVersion: comment.projectionVersion },
    });
    assert.equal(deniedEdit.status(), 403);
    for (const feed of [timeline, readOnly]) {
      await expect(feed.locator("[part~=comment]")).toHaveCount(step + 1);
      for (const body of messages.slice(0, step + 1))
        await expect(feed.getByText(body, { exact: true })).toHaveCount(1);
    }
    await expect(readOnly.locator("textarea, [part~=submit-button], [part~=entry-action]")).toHaveCount(0);
    if (supportsBookmarks) {
      const readBookmark = async client => {
        const response = await client.request.get(timelinePath + "/bookmark" + scope);
        assert.equal(response.status(), 200);
        return response.json();
      };
      const owner = await readBookmark(page);
      assert.equal(owner.revision, 1);
      if (step === 1) {
        assert.ok(owner.target?.entryId);
        savedTarget = owner.target;
      } else assert.deepEqual(owner.target, savedTarget);
      const reader = await readBookmark(viewer);
      assert.equal(reader.revision, 0);
      assert.equal(reader.target, null);
    }
    assert.deepEqual(bookmarkTraffic, step === 1 ? ["GET", "PUT"] : enableHistory ? ["GET"] : []);
    await verifyScripts();
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ driver, step, schemaVersion, version: build.version, verifiedScripts, loaded: [...loaded.keys()],
      bookmarkTraffic, bookmarkIsolationChecked: supportsBookmarks, bookmarkRestored: enableHistory,
      historyEnabled: enableHistory, reloaded: true, viewerPostStatus: denied.status(), viewerEditStatus: deniedEdit.status(),
      readerChecked: true,
      previousComments: step, posted: true, verifiedComments: step + 1, browser: browser.version() }));
  } finally {
    clearTimeout(timeout);
    try {
      await Promise.all([page?.close(), viewer?.close()]);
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
