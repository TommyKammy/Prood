import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

// Only these isolated smoke services construct their URL with a generated password.
const smoke = new Map([
  ["scripts/smoke-runtime.mjs", "postgres://postgres:@db:5432/postgres"],
  ["scripts/smoke-compose.mjs", "postgres://prood:@postgres:5432/prood"],
  ["scripts/zabbix/smoke.mjs", "postgres://postgres:@appdb:5432/postgres"],
]);

function check(path, source) {
  const code = source.replace(/"\s*\+\s*password\s*\+\s*"/g, "");
  for (const [url] of code.matchAll(/\b(?:postgres(?:ql)?|mysql|mongodb|mssql):\/\/[^\s"'`]+/gi)) {
    if (smoke.get(path) === url) continue;
    if (path === "deploy/postgres/.env.example" && url === "postgres://prood:replace-with-strong-postgres-password@postgres:5432/prood") continue;
    if (/^postgres(?:ql)?:\/\/prood:prood@(?:127\.0\.0\.1|localhost):5432\/prood_test$/.test(url)) continue;
    throw new Error("Unreviewed database URL in " + path);
  }
  if (/["']?remote["']?\s*[:=]\s*true\b|\bwrangler\b.*--remote\b/.test(code)) throw new Error("Remote binding in " + path);
  if (/\b[A-Z0-9_]+_DATABASE_URL\b/.test(code)) throw new Error("Additional database binding in " + path);
  if (/["'](?:pg|better-sqlite3|mysql2|mongodb|postgres)["']/.test(code) &&
      /(?:from\s*|(?:import|require)\s*\(\s*)["'](?:pg|better-sqlite3|mysql2|mongodb|postgres)["']/.test(code) &&
      !path.startsWith("packages/persistence/") && path !== "scripts/package-runtime.mjs") {
    throw new Error("Direct driver dependency in " + path);
  }
  if (/new\s+(?:Pool|Client)\s*\(\s*\{[^}]*\bhost\s*:\s*["'`]/.test(code)) throw new Error("Hardcoded pool host in " + path);
}

for (const sample of ["postgres" + "://localhost/other", "remote" + ": true", "OTHER_" + "DATABASE_URL",
  'new Pool(' + '{host:"foreign"})', 'import db ' + 'from "pg"']) {
  assert.throws(() => check("apps/sample.ts", sample));
}
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0");
for (const file of files) {
  if (!/\.(?:[cm]?[jt]sx?|ya?ml|jsonc?|toml|sh|env(?:\.example)?)$/.test(file) ||
      /^(tests|docs)\//.test(file) || file === "scripts/check-database-scope.mjs") continue;
  check(file, readFileSync(file, "utf8"));
}
