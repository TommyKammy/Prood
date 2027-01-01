import { expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const { auditBreakdown, inventory, operations, joinContracts, verifyPending, verifyRuns } = await import(pathToFileURL(resolve("scripts/assessment-counts.mjs")).href);

it("counts concrete audit names once regardless of aliases and operation links", () => {
  expect(auditBreakdown([
    { event: "task.created", operations: ["HTTP", "MCP"] },
    { event: "task.updated", operations: [] },
    { event: "式 CREATED_EVENT_TYPE", operations: [] },
    { event: "式 row.event_type", operations: [] },
  ])).toEqual({ concrete: 2, linked: 1, pendingConcrete: 1, expressions: 2 });
});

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
  const audited = [...end, "task.create.denied"];
  attributeObservations([start, call, audited], passed, lookup, "sqlite");
  attributeObservations([start, call, call, audited], passed, lookup, "postgres");
  attributeObservations([start, call, [...end, "other.denied"]], passed, lookup, "postgres");
  expect(compareObservations([row]).total.forbiddenStateAndAudit).toBe(0);
  attributeObservations([start, call, audited, start, call, end], passed, lookup, "postgres");
  expect(compareObservations([row]).total.forbiddenStateAndAudit).toBe(1);
});

it("requires both enabled and disabled worker variants", () => {
  const rows = [{ key: "Worker retention", contract: {
    file: "unit/timer", title: "scheduled", variants: ["(true)", "(false)"],
  } }];
  const run = (...values: boolean[]) => verifyRuns({ success: true, testResults: [{
    name: "/tests/unit/timer.test.ts", assertionResults: values.map(v => ({
      title: "scheduled (" + v + ")", status: "passed",
    })),
  }] }, rows);
  expect(() => run(true)).toThrow(/variant/);
  expect(() => run(false, true, false)).toThrow(/variant/);
  expect(() => run(true, false)).not.toThrow();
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
  const cross = [{ key: "Worker job", contract: { ...rows[0]!.contract, alsoFile: "unit/timer" } }];
  expect(() => verifyRuns(report(passing), cross)).toThrow(/companion/);
  const separate = report();
  separate.testResults.push({ name: "/tests/unit/timer.test.ts", assertionResults: [passing] });
  expect(() => verifyRuns(separate, cross)).not.toThrow();
});

it.each(["http", "mcp"])("keeps only the known %s fixture envelope around one audited operation", async kind => {
  const { attributeObservations, compareObservations } = await import(pathToFileURL(resolve("scripts/control-results.mjs")).href);
  const http = kind === "http";
  const file = "tests/contracts/" + (http ? "i1a-u01-due-change-http" : "mcp-sdk-parity") + ".test.ts";
  const key = http ? "POST /task" : "MCP create_task";
  const row = { key, category: kind + "-write", sqlite: {}, postgres: {} };
  const lookup = new Map([[key, row]]);
  const test = [file, "case"];
  const passed = new Set([JSON.stringify(test)]);
  const start = ["guard:start", "g", ...test];
  const end = ["guard:verified", "g", ...test, "task.create.denied"];
  const wrapper = [http ? "POST /api/auth/*" : "POST /mcp", 200, ...test];
  const call = [key, 403, ...test];
  const pair = http ? [wrapper, call] : [call, wrapper];
  if (!http) {
    const probe = { ...row, sqlite: {} };
    const trace = (audit?: boolean) => attributeObservations([
      start, ...pair, ["guard:verified", "g", ...test, audit],
    ], passed, new Map([[key, probe]]), "sqlite");
    trace();
    expect(probe.sqlite).not.toHaveProperty("403.comparisons");
    trace(false);
    expect(probe.sqlite).toHaveProperty("403.comparisons.0.audit", false);
  }
  attributeObservations([start, ...pair, end], passed, lookup, "sqlite");
  for (const invalid of [[...pair, call], [...pair].reverse(), pair.map(r => r === wrapper ? [r[0], 401, ...test] : r)]) {
    attributeObservations([start, ...invalid, end], passed, lookup, "postgres");
    expect(compareObservations([row]).total.forbiddenStateAndAudit).toBe(0);
  }
  attributeObservations([start, ...pair, end], passed, lookup, "postgres");
  expect(compareObservations([row]).total.forbiddenStateAndAudit).toBe(1);
});

it.each([400, 401, 404, 409, 422, 429])("requires the same %i rejection and audit on both databases", async code => {
  const { attributeObservations, pairedAudits } = await import(pathToFileURL(resolve("scripts/control-results.mjs")).href);
  const key = "GET /task";
  const row = { key, category: "http-read", postgres: {}, sqlite: {} };
  const lookup = new Map([[key, row]]);
  const test = ["file", "case"];
  const passed = new Set([JSON.stringify(test)]);
  const record = (db: string, status: number, event: string) => attributeObservations([
    ["guard:start", "g", ...test], [key, status, ...test], ["guard:verified", "g", ...test, event],
  ], passed, lookup, db);
  record("sqlite", code, "expected");
  expect(pairedAudits(row, code)).toEqual([]);
  record("postgres", 403, "expected");
  record("postgres", code, "different");
  expect(pairedAudits(row, code)).toEqual([]);
  record("postgres", code, "expected");
  expect(pairedAudits(row, code)).toEqual([{ file: "file", title: "case", event: "expected" }]);
});

const { assessAudits, checks, verifyInternal } =
  await import(pathToFileURL(resolve("scripts/internal-audits.mjs")).href);

it("requires matching internal audit results on both databases and preserves unlinked names", () => {
  const names: string[] = [...new Set<string>(checks.flatMap((row: [string, string, string[]]) => row[2]))].sort();
  const internal = names.map(event => ({ event, operations: [] }));
  const rows = [...internal, { event: "linked", operations: ["POST"] }, { event: "new", operations: [] }];
  const origins = rows.map(({ event }) => ({ event, purpose: "audit" }));
  const db = { internalAudits: names };
  expect(assessAudits(rows, origins).pairedInternal).toBeNull();
  expect(assessAudits(rows, origins, { sqlite: db, postgres: db })).toMatchObject({
    linked: 1, internal: 16, pairedInternal: 16, unlinked: ["new"],
  });
  expect(() => assessAudits(rows, origins, { sqlite: db })).toThrow("postgres");
  expect(() => assessAudits(rows, origins, { sqlite: { internalAudits: names.slice(1) }, postgres: db }))
    .toThrow("sqlite");
  expect(() => assessAudits(rows, origins.slice(1))).toThrow("inventory");
  expect(() => assessAudits(rows, origins.map(r => r.event === "new" ? { ...r, purpose: "unclassified" } : r)))
    .toThrow("purpose");
  expect(() => assessAudits(rows.map(r => ({ ...r, operations: ["post"] })), origins))
    .toThrow("internal audit classification");
});

it("rejects missing, skipped and ambiguous supplementary cases", () => {
  const [name, title] = checks[0];
  for (const statuses of [[], ["skipped"], ["passed", "passed"]]) {
    const suite = { name: "/tests/contracts/" + name + ".test.ts",
      assertionResults: statuses.map(status => ({ title, status })) };
    expect(() => verifyInternal({ success: true, numFailedTests: 0, testResults: [suite] }, []))
      .toThrow("Missing passing test: " + title);
  }
});

it("keeps declarations, delivery, display, realtime and expressions outside the audit denominator", () => {
  const names = new Set<string>(checks.flatMap((row: [string, string, string[]]) => row[2]));
  const origins = [...names].map(event => ({ event, purpose: "audit" }));
  for (const purpose of ["declaration", "delivery", "display", "realtime", "expression"]) {
    origins.push({ event: "example-" + purpose, purpose });
  }
  const rows = origins.map(({ event }) => ({ event, operations: [] }));
  expect(assessAudits(rows, origins)).toMatchObject({
    total: 16, linked: 0, internal: 16, unlinked: [],
    separate: { declaration: 1, delivery: 1, display: 1, realtime: 1, expression: 1 },
  });
  expect(() => assessAudits(rows.map(r => r.event === "example-display" ? { ...r, operations: ["get"] } : r), origins))
    .toThrow("purpose");
});

it.each([
  ["atomic-start-task", "MCP start_task", "task.start.denied", 403],
  ["i1b-change-set-u02", "MCP request_task_change_set", "changeSet.request.denied", 404],
] as const)("isolates the first audited SDK call in %s", async (fixture, key, event, code) => {
  const { attributeObservations } = await import(pathToFileURL(resolve("scripts/control-results.mjs")).href);
  const test = ["tests/contracts/" + fixture + ".test.ts", "case"];
  const passed = new Set([JSON.stringify(test)]);
  const handshake = ["GET /mcp", 200, ...test];
  const call = [key, code, ...test];
  const envelope = ["POST /mcp", 200, ...test];
  function observe(...calls: (string | number)[][]) {
    const row = { category: "mcp-write", sqlite: {} as Record<number, { audits?: unknown[] }> };
    attributeObservations([
      ["guard:start", "g", ...test], ...calls, ["guard:verified", "g", ...test, event],
    ], passed, new Map([[key, row]]), "sqlite");
    return row.sqlite[code]?.audits;
  }
  expect(observe(call, envelope)).toHaveLength(1);
  expect(observe(handshake, call, envelope)).toHaveLength(1);
  expect(observe(call, call, envelope)).toBeUndefined();
  expect(observe(["GET /mcp", 401, ...test], call, envelope)).toBeUndefined();
  expect(observe(handshake, call, ["POST /mcp", 500, ...test])).toBeUndefined();
  expect(observe(handshake, envelope, call)).toBeUndefined();
});

it("requires the permission fixture even for explicit zero-event comparisons", () => {
  const key = "POST /api/v1/projects/:projectId/similar-tasks";
  const sample = () => ({ rows: [{ key }], events: [] });
  const contracts = [[key, "contracts/example", "primary", []]];
  const primaryOnly = () => "primary";
  expect(() => joinContracts(sample(), contracts, primaryOnly)).toThrow(/permission test/);
  const title = "checks signed-in HTTP denials against existing workspace resources";
  const { rows } = joinContracts(sample(), contracts, () => "primary " + title);
  const run = (...statuses: string[]) => verifyRuns({ success: true, testResults: [
    { name: "/tests/contracts/example.test.ts", assertionResults: [{ title: "primary", status: "passed" }] },
    { name: "/tests/contracts/control-permissions.test.ts", assertionResults: statuses.map(status => ({ title, status })) },
  ] }, rows);
  expect(() => run()).toThrow(/permission test/);
  expect(() => run("passed", "pending")).toThrow(/permission test/);
  expect(() => run("passed")).not.toThrow();
});
