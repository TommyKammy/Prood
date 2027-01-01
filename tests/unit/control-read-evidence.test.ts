import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const { readScope, collectReads, assessRead } = await import(pathToFileURL(resolve("scripts/control-read-evidence.mjs")).href);
const rows = readScope() as Array<{ key: string; category: string; group: string }>;

it("keeps the read review aligned with every registered operation", () => {
  expect(["http-read", "mcp-read", "sse"].map(category => rows.filter(r => r.category === category).length))
    .toEqual([123, 34, 1]);
  const table = readFileSync("docs/issue199-5o-operations.md", "utf8");
  expect(table.split("\n").filter(line => line.startsWith("| `")).map(line => line.split(" | ").slice(0, 2)))
    .toEqual(rows.map(row => ["| `" + row.key + "`", row.group]));
});

it("requires the same operation, case, suite and response on both databases", () => {
  const { record, paired } = collectReads();
  record("a", 200, "sqlite", "x", "suite (sqlite) > one");
  record("a", 404, "postgres", "x", "suite (postgres) > one");
  record("a", 200, "postgres", "y", "suite (postgres) > one");
  record("a", 200, "postgres", "x", "suite (postgres) > two");
  record("b", 200, "postgres", "x", "suite (postgres) > one");
  expect(paired("a")).toEqual([]);
  record("a", 200, "postgres", "x", "suite (postgres) > one");
  expect(paired("a")).toEqual([{ file: "x", name: "suite (DB) > one", codes: [200] }]);
});

it("does not credit an unrelated 404 or a successful call alone as a reviewed condition", () => {
  const row = rows.find(r => r.key === "MCP get_project");
  const file = "tests/contracts/mcp-sdk-parity.test.ts";
  expect(() => assessRead(row, [{ file, name: "executes work, knowledge", codes: [200] },
    { file, name: "unrelated", codes: [404] }])).toThrow("Unpaired reviewed case");
  expect(assessRead(rows.find(r => r.key === "GET /api/v1/health"), [])).toMatchObject({ success: "未観測", evidence: "" });
});

it("requires separate evidence for off, shadow and dual", () => {
  const row = rows.find(r => r.key === "MCP list_tasks");
  const cases = ["off", "shadow", "dual"].map(mode => ({
    file: "tests/contracts/stage5b-37-accesskit.test.ts",
    name: "L0 keeps the signed-in member (" + mode + ")", codes: [200, 404],
  }));
  expect(() => assessRead(row, cases.slice(1))).toThrow("Unpaired reviewed case");
  expect(assessRead(row, cases).evidence).toContain("3モード");
});

it("keeps each 5R condition tied to one case with all required responses", async () => {
  const { listChecks, renderListReview } = await import(pathToFileURL(resolve("scripts/control-read-lists.mjs")).href);
  const checks = listChecks as [string, string, string, number[], string][];
  const sample = (key: string) => checks.filter(([operation]) => key === operation)
    .map(([, suite, name, codes]) => ({ file: "tests/contracts/" + suite + ".test.ts", name, codes }));
  expect(new Set(checks.map(([key]) => key)).size).toBe(77);
  expect(renderListReview(sample)).toBe(readFileSync("docs/issue199-5r-operations.md", "utf8"));
  expect(() => renderListReview((key: string) => sample(key).map(c => ({
    ...c, codes: c.codes.filter(code => code !== 404),
  })))).toThrow("Missing or ambiguous evidence");
  expect(() => renderListReview((key: string) => [...sample(key), ...sample(key)])).toThrow("Missing or ambiguous evidence");
});
