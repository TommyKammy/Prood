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

it("assigns each read to one phase and keeps the public exception set explicit", async () => {
  const { phaseMap, publicCases } = await import(pathToFileURL(resolve("scripts/control-read-acceptance.mjs")).href);
  const phases = phaseMap() as Map<string, string>;
  expect([...phases.keys()].sort()).toEqual(rows.map(row => row.key).sort());
  expect(["5O", "5P", "5Q", "5R", "5S"].map(phase =>
    [...phases.values()].filter(value => value === phase).length)).toEqual([15, 26, 31, 77, 9]);
  expect([...publicCases.keys()].sort()).toEqual(rows.filter(r => r.group === "公開範囲").map(r => r.key).sort());
});

it("requires paired success in the designated response test, even if another test reads the same path", async () => {
  const { requireSuccess } = await import(pathToFileURL(resolve("scripts/control-read-acceptance.mjs")).href);
  const check = (codes: number[]) => requireSuccess("GET /healthz", [
    { file: "tests/contracts/public.test.ts", name: "suite > response fields", codes },
    { file: "tests/contracts/other.test.ts", name: "response fields", codes: [200] },
  ], "public", "response fields");
  expect(() => check([403])).toThrow("Missing or ambiguous paired read");
  expect(() => check([200])).not.toThrow();
});

it("requires the reviewed 5T case for each read, including lists filtered with HTTP 200", async () => {
  const { readPermissions } = await import(pathToFileURL(resolve("scripts/control-read-permissions.mjs")).href);
  const { verifyReadPermissions } = await import(pathToFileURL(resolve("scripts/control-read-acceptance.mjs")).href);
  const cases = readPermissions as { key: string; file: string; title: string; status: number }[];
  expect(new Set(cases.map(c => c.key)).size).toBe(12);
  expect(cases.filter(c => c.status === 200).map(c => c.key).sort()).toEqual(["MCP list_templates", "MCP list_trash"]);
  const sample = (key: string) => {
    const { file, title, status } = cases.find(c => c.key === key)!;
    return [{ file: "tests/" + file + ".test.ts", name: "suite > " + title, codes: [...new Set([200, status])] }];
  };
  expect(() => verifyReadPermissions(sample)).not.toThrow();
  for (const { key, title, file, status } of cases) {
    expect(rows.find(r => r.key === key)).toMatchObject({ contract: { permissions: expect.arrayContaining([{ file, title }]) } });
    expect(() => verifyReadPermissions((k: string) => k === key
      ? sample(k).map(c => ({ ...c, codes: c.codes.filter(code => code !== status) })) : sample(k)))
      .toThrow("Missing read permission evidence");
  }
});

it("requires the scope denial audit on both databases and rejects unregistered read events", async () => {
  const { verifyReadAudits } = await import(pathToFileURL(resolve("scripts/control-read-acceptance.mjs")).href);
  const row = rows.find(r => r.key.endsWith("/audit/scope"))!;
  const audit = {
    file: "tests/contracts/stage5b-37-accesskit.test.ts",
    title: "suite > enforces AccessKit policies on recurrence",
    event: "audit.read.denied",
  };
  const result = { 403: { audits: [audit] } };
  expect(() => verifyReadAudits(row, { sqlite: result, postgres: result })).not.toThrow();
  expect(() => verifyReadAudits(row, { sqlite: result, postgres: {} })).toThrow("Missing paired");
  expect(() => verifyReadAudits(row, {
    sqlite: result, postgres: { 403: { audits: [{ ...audit, event: "other.denied" }] } },
  })).toThrow("Unregistered read audit");
});
