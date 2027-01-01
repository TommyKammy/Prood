import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const { remainingWrites, reviewWrite, phase15Writes } = await import(pathToFileURL(resolve("scripts/control-write-evidence.mjs")).href);

it("keeps the two remaining cohorts disjoint after the priority replay review", () => {
  const rows = remainingWrites() as { key: string; comparison: string; category: string }[];
  expect(new Set(rows.map(r => r.key)).size).toBe(129);
  expect(rows.filter(r => r.comparison === "個別照合")).toHaveLength(86);
  expect(rows.filter(r => r.comparison === "認証のみ")).toHaveLength(43);
  expect(rows.filter(r => r.category === "mcp-write")).toHaveLength(24);
  expect(rows.some(r => r.key === "MCP create_note")).toBe(false);
});

function review(code = 403, change: { file?: string; title?: string; code?: number; audit?: string | false } = {}) {
  const sqlite = { code, file: "case.ts", title: "suite (sqlite) > denied", audit: "write.denied" };
  const postgres = { ...sqlite, title: "suite (postgres) > denied", ...change };
  return reviewWrite({
    sqlite: { [code]: { comparisons: [sqlite] } },
    postgres: { [postgres.code]: { comparisons: [postgres] } },
  }, { sqlite: [sqlite], postgres: [postgres] });
}

it("pairs only matching status, file, case and audit across engines", () => {
  expect(review().group).toBe("無変更＋監査");
  expect(review(404).group).toBe("無変更＋監査");
  expect(review(403, { file: "other.ts" }).common).toEqual([]);
  expect(review(403, { title: "suite (postgres) > other" }).common).toEqual([]);
  expect(review(403, { code: 404 }).common).toEqual([]);
  expect(review(403, { audit: "other.denied" }).group).toBe("応答のみ");
  expect(review(403, { audit: false }).group).toBe("応答のみ");
});

it("does not count authentication, validation or conflict as permission checks", () => {
  for (const code of [401, 400, 409, 422, 429]) {
    expect(review(code).group).toBe("要個別確認");
    expect(review(code).common[0].compared).toBe(true);
  }
  const call = { file: "case.ts", title: "case", code: 403 };
  const calls = { sqlite: [call], postgres: [call] };
  const evidence = { 403: { comparisons: [call] } };
  expect(reviewWrite({ sqlite: evidence, postgres: {} }, calls).group).toBe("応答のみ");
  expect(reviewWrite({ sqlite: evidence, postgres: evidence }, calls).group).toBe("無変更");
});

it("keeps all 129 reviewed operations in the published table without counting retries twice", async () => {
  const { readFileSync } = await import("node:fs");
  const table = readFileSync("docs/issue199-5n9-operations.md", "utf8");
  const rows = remainingWrites() as { key: string; comparison: string }[];
  const sections = table.split(/^## /m).slice(1);
  expect(sections).toHaveLength(2);
  for (const [i, group] of ["個別照合", "認証のみ"].entries()) {
    const actual = [...sections[i]!.matchAll(/^\| `([^`]+)` \|/gm)].map(m => m[1]);
    expect(actual.sort()).toEqual(rows.filter(r => r.comparison === group).map(r => r.key).sort());
  }
});

it("renders an operation even when there is no paired response", async () => {
  const { renderWrites } = await import(pathToFileURL(resolve("scripts/control-write-evidence.mjs")).href);
  const output = renderWrites([{ key: "MCP example", file: "contracts/example", comparison: "個別照合",
    group: "要個別確認", common: [] }]);
  expect(output).toContain("| `MCP example` | — | 要個別確認 | — | — | [登録先](../tests/contracts/example.test.ts)");
});

it("registers every reviewed 5N-9 denial with its exact event even without a .denied suffix", async () => {
  const { readFileSync } = await import("node:fs");
  const { cohorts } = await import(pathToFileURL(resolve("scripts/rejection-contracts.mjs")).href);
  const table = readFileSync("docs/issue199-5n9-operations.md", "utf8");
  const checked = table.split("\n").filter(line => line.includes("| 無変更＋監査 |")).map(line => {
    const [, key, , , event] = line.split("|").map(cell => cell.trim());
    return [key!.slice(1, -1), event, 403];
  });
  expect(checked).toHaveLength(8);
  expect(cohorts["5N-10"]).toEqual(expect.arrayContaining(checked));
});

it("keeps exactly the 59 write candidates identified in 5N-14", () => {
  const keys = (phase15Writes() as { key: string }[]).map(row => row.key);
  const reviewed = readFileSync("docs/issue199-5n14-writes.md", "utf8").split("\n")
    .filter(line => /^\| `(POST|PATCH|PUT|DELETE|MCP) /.test(line))
    .map(line => line.split("`")[1])
    .filter(key => key !== "POST /api/v1/workspaces/:workspaceId/business-apps");
  expect(new Set(keys).size).toBe(59);
  expect(keys.sort()).toEqual(reviewed.sort());
});

it("classifies every 5N-15c candidate exactly once without counting entry checks as business denials", async () => {
  const { scopeWrites } = await import("../contracts/control-mcp-scope.js");
  const { sessionWrites } = await import("../contracts/control-http-session.js");
  const candidates = readFileSync("docs/issue199-5n15-operations.md", "utf8").split("\n")
    .filter(line => line.includes("| 要個別確認 |")).map(line => line.split("`")[1]!);
  const rows = readFileSync("docs/issue199-5n15c.md", "utf8").split("\n")
    .filter(line => line.startsWith("| `")).map(line => {
      const [, , group, decision, reason] = line.split("|").map(cell => cell.trim());
      return { key: line.split("`")[1]!, group, decision, reason };
    });
  expect(new Set(candidates).size).toBe(53);
  expect(rows.map(row => row.key).sort()).toEqual(candidates.sort());
  expect(rows.filter(row => row.decision === "要")).toHaveLength(52);
  for (const { key, group, decision, reason } of rows) {
    expect(reason, key).toBeTruthy();
    expect(decision).toBe(key === "PATCH /api/v1/me/preferences" ? "不要" : "要");
    if (key.startsWith("MCP ")) {
      expect(scopeWrites).toContain(key.slice(4));
      expect(group).toBe("MCP");
    } else if (key === "POST /api/worker/oauth/token") {
      expect(group).toBe("資格交換");
    } else {
      expect(sessionWrites).toContain(key);
      expect(group).toBe(key.endsWith("/similar-tasks") ? "読取" : decision === "不要" ? "本人限定" : "HTTP");
    }
  }
});

it("accounts for all 59 reviewed writes without counting the self-only exception as a denial", async () => {
  const { permissionChecks } = await import(pathToFileURL(resolve("scripts/control-permission-checks.mjs")).href);
  const { cohorts } = await import(pathToFileURL(resolve("scripts/rejection-contracts.mjs")).href);
  const permissions = permissionChecks as { condition?: string; key: string; phase: string; audit: string | false; event: string }[];
  const registered = permissions.filter(c => ["5N-15b", "5N-15d", "5N-15e", "5N-15f"].includes(c.phase));
  const messages = cohorts["5N-15a"].map(([key]: string[]) => key);
  const reviewed = [...messages, ...registered.map(c => c.key), "PATCH /api/v1/me/preferences"];
  expect(reviewed.sort()).toEqual(phase15Writes().map((r: { key: string }) => r.key).sort());
  expect(registered.filter(c => c.event === "worker_audit")).toHaveLength(4);
  expect(registered.filter(c => c.audit === false && c.event !== "worker_audit")).toHaveLength(35);
  expect(new Set(permissions.map(c => JSON.stringify([c.key, c.condition]))).size).toBe(permissions.length);
});

it("keeps all 35 nonmember checks distinct from the member audit requirements", async () => {
  const { permissionChecks } = await import(pathToFileURL(resolve("scripts/control-permission-checks.mjs")).href);
  type Check = { phase: string; key: string; code: number; audit: string | false; event: string };
  const cases = (permissionChecks as Check[]).filter(c =>
    c.phase.startsWith("5N-15") && c.audit === false && c.event !== "worker_audit");
  const rows = readFileSync("docs/issue199-5n16-audit.md", "utf8").split("\n")
    .filter(line => line.startsWith("| `")).map(line => {
      const [, , status, outside, inside, reason] = line.split("|").map(cell => cell.trim());
      expect(outside).toBe("追加なし");
      expect(reason).toBeTruthy();
      const source = reason?.match(/\]\(\.\.\/(packages\/application\/src\/work\/[\w-]+\.ts)\)$/)?.[1];
      expect(source).toBeDefined();
      expect(readFileSync(source!, "utf8").length).toBeGreaterThan(0);
      return { key: line.split("`")[1], code: Number(status), inside };
    });
  expect(rows).toHaveLength(35);
  expect(rows.map(r => r.code + " " + r.key).sort()).toEqual(cases.map(c => c.code + " " + c.key).sort());
  expect(rows.filter(r => r.code === 403)).toHaveLength(13);
  for (const [kind, count] of Object.entries({ 追加: 13, 最小化: 3, 永続化: 1, 既存: 10, 対象外: 8 })) {
    expect(rows.filter(r => r.inside === kind)).toHaveLength(count);
  }
});

it("links the 27 member audit requirements without replacing any nonmember comparisons", async () => {
  const { permissionChecks } = await import(pathToFileURL(resolve("scripts/control-permission-checks.mjs")).href);
  type Check = { phase: string; key: string; code: number; audit: string | false; condition?: string };
  const checks = permissionChecks as Check[];
  const rows = readFileSync("docs/issue199-5n16-audit.md", "utf8").split("\n")
    .filter(line => line.startsWith("| `"));
  const members = checks.filter(check => check.condition === "member");
  expect(members).toHaveLength(27);
  for (const line of rows) {
    const key = line.split("`")[1]!;
    const group = line.split("|")[4]!.trim();
    const found = members.filter(check => check.key === key);
    expect(checks.some(c => c.key === key && !c.condition && c.audit === false), key).toBe(true);
    if (group === "対象外") {
      expect(found, key).toHaveLength(0);
      continue;
    }
    const phase = group === "既存" ? "5N-19" : group === "追加" ? "5N-18" : "5N-17";
    expect(found, key).toEqual([expect.objectContaining({ phase, code: 403, audit: expect.any(String) })]);
  }
});
