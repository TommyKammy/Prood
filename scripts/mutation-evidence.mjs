import { casesFor, verify } from "./check-append-evidence.mjs";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const databases = ["sqlite", "postgres"];

// Only attribute a comparison to one registered write. The MCP transport and
// session setup are not entries in the mutation inventory.
export function verifiedRejections(routes, records) {
  const active = new Map();
  const verified = [];
  for (const record of records) {
    const [route, status, file, name] = record;
    if (!name) continue;
    const key = JSON.stringify([file, name]);
    const guard = active.get(key);
    if (route === "guard:start") {
      active.set(key, { id: status, writes: [] });
    } else if (route === "guard:verified") {
      if (!guard || guard.id !== status) {
        active.delete(key);
        continue;
      }
      const [write] = guard.writes;
      if (guard.writes.length === 1 && [400, 409].includes(write[1])) verified.push(write);
      guard.writes = [];
    } else if (guard && routes.has(route)) {
      guard.writes.push(record);
    }
  }
  return verified;
}

export function evidence(groups, traces) {
  const routes = new Map(groups.flatMap(({ routes, check }) =>
    routes.map(route => [route, { check, sqlite: new Map(), postgres: new Map() }])));
  for (const db of databases) {
    for (const [route, status, file, name] of traces[db]) {
      const row = routes.get(route);
      if (!row || !name) continue;
      if (!/^tests\/contracts\/[\w.-]+\.test\.ts$/.test(file) || file.includes("..")) throw Error(file);
      const result = status >= 200 && status < 300 ? "成功" : String(status);
      if (!row[db].has(result)) row[db].set(result, new Set());
      row[db].get(result).add(file);
    }
    for (const [route, status, file] of verifiedRejections(routes, traces[db])) {
      const results = routes.get(route)[db];
      const key = "比較" + status;
      if (!results.has(key)) results.set(key, new Set());
      results.get(key).add(file);
    }
    for (const prefix of ["MCP ", "/api/"]) {
      if (![...routes].some(([key, row]) => key.includes(prefix) && row[db].size)) {
        throw Error(db + " missing trace for " + prefix);
      }
    }
  }
  const entries = [...routes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const both = (row, code) => databases.every(db => row[db].has(code));
  const count = predicate => entries.filter(([, row]) => predicate(row)).length;
  const files = new Set();
  const lines = entries.map(([key, row]) => {
    const cells = databases.map(db => {
      const results = [...row[db]].sort(([a], [b]) => a.localeCompare(b, "en"));
      return results.map(([code, paths]) => {
        const file = [...paths].sort()[0];
        files.add(file);
        return "[" + code + "][" + file.split("/").pop() + "]";
      }).join(" ") || "—";
    });
    return "| `" + key + "` | " + row.check + " | " + cells.join(" | ") + " |";
  });
  return [
    "# #143 更新入口と契約テストの実行記録", "",
    "両DBで呼出あり " + count(r => r.sqlite.size && r.postgres.size) + " / " + entries.length +
      "件。両DBで成功あり " + count(r => both(r, "成功")) + "件。", "",
    "照合・条件付のうち両DBで成功・400・409をすべて観測した入口は " +
      count(r => ["照合", "条件付"].includes(r.check) && ["成功", "400", "409"].every(c => both(r, c))) +
      " / " + count(r => ["照合", "条件付"].includes(r.check)) + "件。", "",
    "照合・条件付のうち両DBで拒否前後のDB比較が通過した入口は、409が " +
      count(r => ["照合", "条件付"].includes(r.check) && both(r, "比較409")) + "件、400が " +
      count(r => ["照合", "条件付"].includes(r.check) && both(r, "比較400")) + "件。", "",
    "各リンクはその結果を観測した代表ファイル。HTTPは2xx、MCPはツールの正常返却を成功とする。— は未観測。テストデータ作成時の呼出も含む。比較400・比較409は、同一試験で台帳上の呼出を1件だけ挟み、指定した表の不変性を確認した記録。拒否理由や比較対象はリンク先の試験を参照。[判定範囲と再計測手順](issue143-acceptance.md)を参照。", "",
    "| 入口 | 分類 | SQLite | PostgreSQL |", "| --- | --- | --- | --- |",
    ...lines, "", ...[...files].sort().map(file => "[" + file.split("/").pop() + "]: ../" + file), "",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw Error("Set DATABASE_URL to a disposable PostgreSQL test database");
  const dir = mkdtempSync(join(tmpdir(), "prood-evidence-"));
  console.log("Trace directory:", dir);
  const traces = {};
  for (const db of databases) {
    execFileSync("pnpm", ["exec", "vitest", "run", "--config", "scripts/mutation-trace.config.mjs",
      "--maxWorkers=4", "--minWorkers=1"], {
      stdio: "inherit", env: { ...process.env, PROOD_TRACE_DIR: dir, PROOD_TEST_DB: db },
    });
    traces[db] = readdirSync(dir).filter(file => file.startsWith(db + "-") && file.endsWith(".jsonl"))
      .flatMap(file => readFileSync(join(dir, file), "utf8").trim().split("\n").map(line => JSON.parse(line)));
  }
  const groups = JSON.parse(readFileSync("scripts/mutation-review.json", "utf8"));
  const cases = casesFor(groups, readFileSync("docs/mutation-append.md", "utf8"));
  for (const db of databases) verify(cases, traces[db], db);
  writeFileSync("docs/mutation-evidence.md", evidence(groups, traces));
}
