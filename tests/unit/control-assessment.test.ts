import { expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const { inventory, operations, joinContracts, verifyPending, verifyRuns } = await import(pathToFileURL(resolve("scripts/assessment-counts.mjs")).href);

it("joins every reviewed write, including multi-method HTTP registrations", () => {
  const { rows, events } = inventory();
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: "GET /api/v1/projects/:projectId/overview", category: "http-read" }),
    expect.objectContaining({ key: "PUT /api/v1/projects/:projectId/overview", category: "http-write" }),
    expect.objectContaining({ category: "sse" }), expect.objectContaining({ category: "mcp-read" }),
    expect.objectContaining({ category: "cli" }), expect.objectContaining({ category: "worker" }),
  ]));
  expect(events).toContain("task.deleted");
});

it("rejects unknown registrations and stale write classifications", () => {
  const block = (line: string) => "## routes/test.ts\n\n```text\n" + line + "\n```";
  expect(() => operations(block("POST /new"), "#### CLI", [])).toThrow(/classification/);
  expect(() => operations(block("UNKNOWN /new"), "#### CLI", [])).toThrow(/Unclassified/);
  expect(() => operations(block("GET /read"), "#### CLI", [{ routes: ["DELETE /old"], check: "状態" }])).toThrow(/Missing/);
});

it("blocks unregistered additions and stale test references without counting debt as coverage", () => {
  const sample = () => ({ rows: [{ key: "GET /new" }], events: ["read.denied"] });
  const empty = { operations: [], events: [] };
  const contract = [["GET /new", "contracts/read", "checks access", ["read.denied"]]];
  const missing = joinContracts(sample(), []);
  expect(() => verifyPending(missing, empty)).toThrow(/GET .new/);
  expect(() => verifyPending(missing, { ...empty, operations: ["GET /new"] })).toThrow(/read.denied/);
  expect(() => joinContracts(sample(), contract, () => "")).toThrow(/Missing test/);
  const linked = joinContracts(sample(), contract, () => 'it("checks access", test)');
  expect(verifyPending(linked, empty)).toEqual(empty);
  expect(() => verifyPending(linked, { ...empty, events: ["read.denied"] })).toThrow(/obsolete/);
});

it("does not accept a skipped, unrelated or incomplete mode matrix", () => {
  const contract = { file: "contracts/sample", title: "checks %s", parameter: "delete", modes: ["off", "dual"] };
  const rows = [{ key: "DELETE /task", contract }];
  const result = (mode: string, status = "passed") => ({ title: "checks delete", status, ancestorTitles: ["evidence: " + mode] });
  const report = (...assertionResults: ReturnType<typeof result>[]) =>
    ({ success: true, testResults: [{ name: "/tests/contracts/sample.test.ts", assertionResults }] });
  expect(() => verifyRuns(report(result("off"), result("dual")), rows)).not.toThrow();
  expect(() => verifyRuns(report(result("off")), rows)).toThrow(/dual/);
  expect(() => verifyRuns(report(result("off"), result("dual", "pending")), rows)).toThrow(/passing/);
  expect(() => verifyRuns(report(result("off"), { ...result("dual"), title: "checks share" }), rows)).toThrow(/dual/);
  expect(() => verifyRuns({ success: false }, rows)).toThrow(/Incomplete/);
});

const { lineEvidence, pairedResults } = await import(pathToFileURL(resolve("scripts/control-results.mjs")).href);

it("distinguishes an unexecuted mapped line from a missing source map", () => {
  const sites = [1, 2, 3].map(line => ({ category: "stop", path: "job.ts", line }));
  const file = {
    statementMap: { a: { start: { line: 1 } }, b: { start: { line: 2 } }, c: { start: { line: 1 } } },
    s: { a: 1, b: 0, c: 0 },
  };
  expect(lineEvidence(sites, { [resolve("job.ts")]: file })).toEqual({
    stop: { observed: 1, notObserved: 1, unmapped: 1 },
  });
});

it("requires matching revisions, registrations and both database reports", () => {
  const sqlite = { db: "sqlite", passed: 2, branches: { covered: 1 }, registered: ["A"], revision: "same" };
  const postgres = { ...sqlite, db: "postgres" };
  expect(pairedResults({ sqlite, postgres }, "same", ["A"])).toEqual({ sqlite, postgres });
  expect(() => pairedResults({ sqlite }, "same", ["A"])).toThrow(/postgres/);
  expect(() => pairedResults({ sqlite, postgres }, "changed", ["A"])).toThrow(/stale/);
  expect(() => pairedResults({ sqlite, postgres }, "same", ["B"])).toThrow(/stale/);
});

it("only attributes a state comparison to a single request in a passing test", async () => {
  const { attributeObservations, compareObservations } = await import(pathToFileURL(resolve("scripts/control-results.mjs")).href);
  const key = "POST /task";
  const row = { key, category: "http-write", postgres: {}, sqlite: {} };
  const lookup = new Map([[key, row]]);
  const test = ["file", "case"];
  const passed = new Set([JSON.stringify(test)]);
  const start = ["guard:start", "g", ...test];
  const end = ["guard:verified", "g", ...test];
  const call = [key, 403, ...test];
  expect(attributeObservations([start, call, end], new Set(), lookup, "sqlite")).toBe(0);
  attributeObservations([start, call, end], passed, lookup, "postgres");
  attributeObservations([start, call, call, end], passed, lookup, "sqlite");
  expect(compareObservations([row]).total.forbiddenStateCompared).toBe(0);
  attributeObservations([start, call, end], passed, lookup, "sqlite");
  expect(compareObservations([row]).total.forbiddenStateCompared).toBe(1);
});

it("requires separate positive evidence when the primary test only covers denial", () => {
  const rows = [{ key: "POST /view", contract: { file: "contracts/example", title: "denies", also: ["allows"] } }];
  const passing = { title: "allows", status: "passed" };
  const report = (...others: typeof passing[]) => ({ success: true, testResults: [{
    name: "/tests/contracts/example.test.ts", assertionResults: [{ title: "denies", status: "passed" }, ...others],
  }] });
  expect(() => verifyRuns(report(passing), rows)).not.toThrow();
  expect(() => verifyRuns(report(), rows)).toThrow(/companion/);
  expect(() => verifyRuns(report({ ...passing, status: "pending" }), rows)).toThrow(/companion/);
  expect(() => verifyRuns(report(passing, passing), rows)).toThrow(/companion/);
});
