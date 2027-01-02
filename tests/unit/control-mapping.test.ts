import { it, expect } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const load = (name: string) => import(pathToFileURL(resolve("scripts/" + name + ".mjs")).href);
const { caseIndex, classifyRoute, indexTest, mapping, routePaths } = await load("control-mapping");
const { attributeObservations } = await load("control-results");

it("separates missing observations, missing success and ambiguous status pairs", () => {
  const classify = (sqlite: object, postgres: object) => classifyRoute({ sqlite, postgres });
  expect(classify({}, {})).toBe("unobserved");
  expect(classify({ 200: {} }, {})).toBe("oneDatabase");
  expect(classify({ 403: {} }, { 200: {} })).toBe("noPairedSuccess");
  expect(classify({ 201: {}, 403: {} }, { 200: {}, 404: {} })).toBe("successWithoutPaired403Or404");
  expect(classify({ 201: {}, 404: {} }, { 204: {}, 404: {} })).toBe("success404");
  const guard = { 200: {}, 403: { stateCompared: true } };
  expect(classify(guard, { 200: {}, 403: {} })).toBe("success403");
  expect(classify(guard, guard)).toBe("success403Compared");
});

it("pairs only the same operation, file and case in both databases", () => {
  const { add, examples } = caseIndex();
  for (const db of ["sqlite", "postgres"]) {
    const title = "Suite (" + db + ") > case";
    add("A", 200, db, "a", title);
    add("B", 403, db, "a", title);
    add("A", 403, db, "b", title);
    add("A", 403, db, "a", title + " 2");
    add("A", 404, db, "a", title);
    add("A", 401, db, "a", title);
  }
  add("A", 403, "sqlite", "a", "Suite (sqlite) > case");
  expect(examples("A", 403)).toEqual([]);
  expect(examples("A", 404)).toEqual([{ file: "a", sqlite: "Suite (sqlite) > case", postgres: "Suite (postgres) > case" }]);
});

it("ignores unmatched and non-response records when collecting cases", () => {
  const calls: unknown[] = [];
  const lookup = new Map([["A", { sqlite: {} }]]);
  attributeObservations([["A", 403, "x", "skipped"], ["B", 200, "x", "case"],
    ["A", [200, 200], "x", "case"], ["A", 204, "x", "case"]],
  new Set([JSON.stringify(["x", "case"])]), lookup, "sqlite", (...args: unknown[]) => calls.push(args));
  expect(calls).toEqual([["A", 204, "sqlite", "x", "case"]]);
});

it("keeps static audit and CLI references separate from reviewed contracts", () => {
  const keys = ["a.done", "b.done", "c.done", "式 event.type", "CLI admin create"];
  const refs = new Map(keys.map(key => [key, []]));
  indexTest("fixture.ts", `
    // expect(ev).toBe("c.done")
    const setup = "b.done";
    expect(rows.filter(r => r.eventType === "a.done")).not.toEqual([]);
    run(["admin", "create", ...args]);
  `, refs);
  const audits = keys.slice(0, 4).map(event => ({ event, operations: [] as string[] }));
  audits.push({ event: "already", operations: ["A"] });
  const result = mapping([{ key: "CLI admin create", category: "cli" }, { key: "A", contract: {} }], audits, [], refs);
  expect(result.summary).toEqual({ operations: 1, categories: { cli: { argv: 1 } },
    events: 4, audit: { expect: 1, literal: 1, noLiteral: 1, expression: 1 } });
  expect(result.events[0].refs).toEqual([{ file: "fixture.ts", line: 4, kind: "expect" }]);
});

it("indexes template paths as references without counting them as executed requests", () => {
  const key = "GET /api/example/:id/list";
  const rows = [{ key, category: "http-read" }];
  const refs = new Map([[key, []]]);
  indexTest("example.ts", 'mock(`/api/example/${id}/list?limit=5`);', refs, routePaths(rows));
  const result = mapping(rows, [], [{ key, sqlite: {}, postgres: {} }], refs);
  expect(result.operations[0]).toMatchObject({
    group: "unobserved", paths: [{ file: "example.ts", kind: "path", line: 1 }],
  });
});

it("requires full reruns of failed files and rejects skipped replacements", async () => {
  const { retrySuites, passedCases } = await load("control-traces");
  const test = (title: string, status: string) => ({ title, ancestorTitles: ["group"], status });
  const suite = (status: string, name = "a") => ({
    name: resolve(name), status, assertionResults: [test("one", status), test("two", "passed")],
  });
  const first = { numFailedTests: 1, testResults: [suite("failed"), suite("passed", "b")] };
  const retry = { success: true, numFailedTests: 0, numPassedTests: 2, testResults: [suite("passed")] };
  const [original, replacement] = retrySuites(first, retry);
  expect(original).toEqual([suite("passed", "b")]);
  expect(replacement).toEqual(retry.testResults);
  expect(passedCases([...original, ...original]).size).toBe(0);
  expect(() => retrySuites(first, { ...retry, success: false })).toThrow();
  expect(() => retrySuites(first, { ...retry, testResults: [suite("passed", "b")] })).toThrow();
  retry.testResults[0]!.assertionResults[0]!.status = "skipped";
  expect(() => retrySuites(first, retry)).toThrow();
});

it("keeps review leads separate from acceptance and distinguishes public metadata from worker calls", async () => {
  const { reviewQueue } = await load("control-review-queue");
  const row = { category: "http-read", key: "GET /api/worker/v1/tasks", group: "success403" };
  expect(reviewQueue([
    row, { ...row, key: "GET /healthz", group: "unobserved" },
    { ...row, key: "MCP get_task", category: "mcp-read", sameCase403: [{}] },
    { ...row, key: "MCP update_task", category: "mcp-write", group: "noPairedSuccess" },
    { ...row, key: "GET /api/v1/me", group: "oneDatabase" },
    { ...row, key: "GET /api/v1/workspaces/:workspaceId/inbox", group: "successWithoutPaired403Or404" },
  ]).map((r: { next: string }) => r.next)).toEqual([
    "試験間照合", "公開仕様", "同一試験", "成功例", "観測確認", "拒否条件",
  ]);
  expect(reviewQueue([row])[0]).toMatchObject({ area: "AI担当者" });
  expect(reviewQueue([row])[0]).not.toHaveProperty("contract");
  expect(() => reviewQueue([row, row])).toThrow("Duplicate operation");
  expect(() => reviewQueue([{ ...row, key: "GET /future" }])).toThrow("Review classification");
});

it("pairs bracketed DB suite names without merging different test titles", () => {
  const { add, examples } = caseIndex();
  for (const db of ["sqlite", "postgres"]) {
    for (const status of [200, 403]) {
      add("A", status, db, "a", `Suite [${db}] > case`);
      add("B", status, db, "a", `Suite [${db}] > case [${db}]`);
    }
  }
  expect(examples("A", 403)).toHaveLength(1);
  expect(examples("B", 403)).toEqual([]);
});

it("requires a successful observation in each DB from the named operation tests", async () => {
  const { linkedCalls } = await load("control-review-queue");
  const { add, results } = linkedCalls([
    ["A", "contracts/a", "handles %s", [], { parameter: "write", alsoFile: "contracts/b", also: ["accepts"] }],
    ["B", "contracts/a", "handles read", []],
  ]);
  for (const db of ["sqlite", "postgres"]) {
    add("A", 403, db, "tests/contracts/a.test.ts", "suite > handles write");
    add("A", 200, db, "tests/contracts/b.test.ts", "suite > accepts");
    add("B", 200, db, "tests/contracts/a.test.ts", "suite > handles write");
    add("B", 200, db, "tests/contracts/b.test.ts", "suite > handles read");
  }
  add("B", 200, "sqlite", "tests/contracts/a.test.ts", "suite > handles read");
  expect(results()).toMatchObject([
    { key: "A", success: true, common: [403] },
    { key: "B", success: false, postgres: [] },
  ]);
});
