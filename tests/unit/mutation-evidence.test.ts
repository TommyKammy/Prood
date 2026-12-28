import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
// @ts-ignore -- standalone ESM reporting script without a declaration file.
import { evidence } from "../../scripts/mutation-evidence.mjs";

const groups = [{ check: "照合", routes: ["PATCH /api/test", "MCP test", "MCP missing"] }];
const call = (route: string, status: number, name = "scenario") =>
  [route, status, "tests/contracts/example.test.ts", name];

it("keeps unobserved routes and separates DB-specific outcomes and fixture calls", () => {
  const common = [call("MCP test", 200), call("PATCH /api/test", 400), call("MCP missing", 200, "")];
  const sqlite = [...common, call("PATCH /api/test", 200), call("PATCH /api/test", 409)];
  const postgres = [...common, call("PATCH /api/test", 200)];
  const report = evidence(groups, { sqlite, postgres });
  expect(report).toContain("両DBで呼出あり 2 / 3件。両DBで成功あり 2件");
  expect(report).toContain("すべて観測した入口は 0 / 3件");
  expect(report).toContain("| `MCP missing` | 照合 | — | — |");
  expect(evidence(groups, { sqlite, postgres: sqlite })).toContain("すべて観測した入口は 1 / 3件");
  expect(() => evidence(groups, { sqlite, postgres: [call("MCP test", 200)] })).toThrow(/postgres missing/);
});

it("maps every reviewed entry once and links only existing contract tests", () => {
  const review = JSON.parse(readFileSync("scripts/mutation-review.json", "utf8")) as {
    check: string; routes: string[];
  }[];
  const report = readFileSync("docs/mutation-evidence.md", "utf8");
  const rows = [...report.matchAll(/^\| `([^`]+)` \| ([^ ]+) \|/gm)].map(m => [m[1], m[2]]);
  expect(rows.sort()).toEqual(review.flatMap(g => g.routes.map(route => [route, g.check])).sort());
  // This checks the recorded snapshot. Regenerate it to confirm live HTTP/MCP behavior.
  for (const line of report.split("\n").filter(line => line.startsWith("| `"))) {
    const [, route, check, sqlite, postgres] = line.split("|").map(part => part.trim());
    for (const [db, results] of [["SQLite", sqlite], ["PostgreSQL", postgres]] as const) {
      const label = db + " " + route;
      expect(results, label).toContain("[成功][");
      if (check !== "照合" && check !== "条件付") continue;
      expect(results, label).toContain("[409][");
      // Mandatory MCP arguments are checked by the SDK before tracing starts.
      // Conditional upserts reach the application, which can distinguish create from update.
      if (check === "照合" && route!.startsWith("`MCP ")) continue;
      // Adding an existing member conflicts. Only role changes and removals take a revision.
      if (route === "`POST /api/v1/projects/:projectId/members`") continue;
      expect(results, label).toContain("[400][");
    }
  }
  const files = new Set([...report.matchAll(/^\[(.+)\]: \.\.\/tests\/contracts\/(.+)$/gm)].map(m => {
    expect(m[1]).toBe(m[2]);
    expect(existsSync("tests/contracts/" + m[2])).toBe(true);
    return m[1];
  }));
  expect(files.size).toBeGreaterThan(0);
  for (const match of report.matchAll(/\]\[([^\]]+)\]/g)) expect(files.has(match[1])).toBe(true);
});
