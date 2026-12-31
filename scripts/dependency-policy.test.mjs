import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyArchives, deploymentImages } from "./dependency-sources.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { notices, assess, japanDay } from "./dependency-policy.mjs";

const id = "GHSA-test-1234-5678";
const alert = severity => ({
  state: "open", created_at: "2026-01-01T00:00:00Z", security_advisory: { ghsa_id: id }, security_vulnerability: { severity },
});

test("count open serious notices across pages once at highest severity", () => {
  const pages = [[alert("high")], [alert("critical"), alert("high")]];
  assert.deepEqual([...notices(pages)], [[id, { severity: "critical", found: "2026-01-01" }]]);
  assert.equal(notices([[alert("medium"), alert("low")]]).size, 0);
});

test("distinguish empty results from missing or malformed pages", () => {
  assert.equal(notices([[]]).size, 0);
  for (const bad of [null, [], [{}], [[{}]], [[alert("unknown")]]]) assert.throws(() => notices(bad));
});

test("vendor evidence requires both digests and a source revision", () => {
  const item = { file: "a.tgz", upstreamMatch: true, lockMatch: true, commit: "a".repeat(40), repository: "example" };
  verifyArchives([item]);
  assert.throws(() => verifyArchives([]));
  for (const key of ["upstreamMatch", "lockMatch", "commit", "repository"]) {
    assert.throws(() => verifyArchives([{ ...item, [key]: undefined }]));
  }
});

test("keep the deployment and pilot runtime pins aligned", () => {
  const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const version = read(".node-version").trim();
  const manifest = JSON.parse(read("package.json"));
  const dockerfile = read("Dockerfile");
  const [node] = deploymentImages(dockerfile, read("deploy/postgres/docker-compose.yml"));
  assert.equal(node, `node:${version}-bookworm-slim`);
  assert.ok(dockerfile.includes(" " + manifest.packageManager + "\n"));
  const image = read("apps/ai-runner/pilot/Dockerfile").match(/^FROM (node@sha256:[a-f0-9]{64}) AS node$/m);
  assert.ok(image);
  assert.ok(read("apps/ai-runner/pilot/run.sh").split("\n").includes("node=" + image[1]));
});

test("review changed build stages and additional deployment images", () => {
  const dockerfile = "FROM node:26 AS base\nFROM base AS build\nFROM node:26 AS runtime";
  const compose = '    image: postgres:${PG_VERSION:-16}-alpine';
  assert.equal(deploymentImages(dockerfile, compose).length, 3);
  assert.throws(() => deploymentImages(dockerfile + "\nFROM other", compose));
  assert.throws(() => deploymentImages(dockerfile, compose + "\n    image: other"));
});

const critical = notices([[alert("critical")]]);
const entry = { id, found: "2026-01-01", due: "2026-01-08", reason: "Update pending" };

test("deadlines include day 7 and day 30, but never the next day", () => {
  for (const [severity, due, next] of [["critical", "2026-01-08", "2026-01-09"], ["high", "2026-01-31", "2026-02-01"]]) {
    const active = notices([[alert(severity)]]);
    assert.deepEqual(assess(active, [{ ...entry, due }], due), []);
    assert.deepEqual(assess(active, [{ ...entry, due }], next), ["expired"]);
    assert.deepEqual(assess(active, [{ ...entry, due: next }], due), ["invalid"]);
  }
});

test("require registration, valid dates, original discovery and one record per ID", () => {
  const today = "2026-01-05";
  assert.deepEqual(assess(critical, [], today), ["unregistered"]);
  for (const patch of [{ due: "2026-02-30" }, { reason: " " }, { due: "2025-12-31" },
    { found: "2026-01-02" }, { found: "2026-01-06" }]) {
    assert.deepEqual(assess(critical, [{ ...entry, ...patch }], today), ["invalid"]);
  }
  assert.throws(() => assess(critical, [entry, entry], today));
  assert.throws(() => assess(critical, {}, today));
  assert.deepEqual(assess(new Map(), [entry], "2026-01-09"), ["expired"]);
});

test("extension preserves original deadline and requires reason and PO approval", () => {
  const extension = { due: "2026-01-10", reason: "Awaiting upstream", approvedBy: "PO" };
  const check = (patch, date = "2026-01-10") => assess(critical, [{ ...entry, extension: { ...extension, ...patch } }], date);
  assert.deepEqual(check({}), []);
  assert.deepEqual(check({}, "2026-01-11"), ["expired"]);
  for (const patch of [{ reason: "" }, { approvedBy: "other" }, { due: entry.due }, { due: "invalid" }]) {
    assert.deepEqual(check(patch), ["invalid extension"]);
  }
});

test("CLI distinguishes unavailable, empty and unregistered notices in both modes", t => {
  const dir = mkdtempSync(join(tmpdir(), "prood-notices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "pages.json");
  const ledger = join(dir, "ledger.json");
  writeFileSync(ledger, "[]");
  const run = mode => spawnSync(process.execPath, [
    fileURLToPath(new URL("./dependency-policy.mjs", import.meta.url)), source, ledger,
  ], { encoding: "utf8", env: { ...process.env, DEPENDENCY_POLICY: mode } });
  assert.equal(run("development").status, 0);
  assert.match(run("development").stdout, /Status unknown/);
  assert.equal(run("release").status, 1);
  writeFileSync(source, "[[]]");
  assert.equal(run("release").status, 0);
  writeFileSync(source, JSON.stringify([[alert("high")]]));
  const development = run("development");
  assert.equal(development.status, 0);
  assert.match(development.stdout, /::warning::.*unregistered/);
  assert.ok(!development.stdout.includes(id));
  assert.equal(run("release").status, 1);
  assert.notEqual(run("typo").status, 0);
});

test("JST midnight changes both discovery and expiry without shifting date-only inputs", () => {
  const created_at = "2025-12-31T15:00:00Z";
  const active = notices([[{ ...alert("critical"), created_at }]]);
  assert.equal(active.get(id).found, entry.found);
  for (const [time, expected] of [["14:59:59", []], ["15:00:00", ["expired"]], ["15:30:00", ["expired"]]]) {
    assert.deepEqual(assess(active, [entry], japanDay(new Date("2026-01-08T" + time + "Z"))), expected);
  }
  assert.throws(() => notices([[{ ...alert("high"), created_at: "2026-02-30T00:00:00Z" }]]));
});
