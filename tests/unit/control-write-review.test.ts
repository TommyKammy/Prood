import { it, expect } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { sessionWrites } from "../contracts/control-http-session.js";
import { scopeWrites } from "../contracts/control-mcp-scope.js";

const load = (name: string) => import(pathToFileURL(resolve("scripts/" + name + ".mjs")).href);
const { inventory } = await load("assessment-counts");
const { writeCohort } = await load("control-write-review");

it("partitions the 221 unlinked 5A writes without overlap or substituting reads", () => {
  const rows: { key: string; category: string; boundary?: string }[] = inventory().rows;
  const writes = rows.filter(r => r.category.endsWith("-write"));
  const cohort = writeCohort();
  const session = new Set<string>(sessionWrites);
  const scope = new Set(scopeWrites.map(name => "MCP " + name));
  expect(writes.filter(r => session.has(r.key) && r.boundary === "session")).toHaveLength(50);
  expect(writes.filter(r => scope.has(r.key) && r.boundary === "scope")).toHaveLength(35);
  const keys = new Set([...session, ...scope, ...cohort.keys(),
    "POST /api/webhooks/github/:webhookId", "POST /api/worker/oauth/token",
    ...["wait", "resume", "release"].map(op => "POST /api/worker/v1/tasks/:id/" + op)]);
  expect(keys.size).toBe(221);
  expect(writes.filter(r => keys.has(r.key))).toHaveLength(221);
  expect(writes.filter(r => cohort.has(r.key) && r.category === "http-write")).toHaveLength(125);
  expect(writes.filter(r => cohort.has(r.key) && r.category === "mcp-write")).toHaveLength(6);
});

it("does not substitute a successful call for the repeated session or SDK checks", async () => {
  const { boundaryEvidence } = await load("control-write-review");
  const { contracts } = await load("control-contracts");
  const calls = sessionWrites.flatMap(key => Array.from({ length: 2 }, () =>
    [key, 401, "tests/contracts/control-http.test.ts", "requires a session on each of the 50 mounted HTTP writes"]));
  for (const [key, file, title] of contracts) {
    if (key.startsWith("POST /api/worker/") || key.startsWith("POST /api/webhooks/"))
      calls.push([key, 401, "tests/" + file + ".test.ts", title]);
  }
  const sdk = [{ file: "tests/contracts/mcp-sdk-parity.test.ts", title: "executes work, knowledge, custom-field, profile/OOO flows" }];
  const traces = inventory().rows.map(({ key }: { key: string }) => ({ key, sqlite: { 200: {} }, postgres: { 200: {} } }));
  const paired = { sqlite: calls, postgres: calls };
  const passed = { sqlite: sdk, postgres: sdk };
  expect(boundaryEvidence(traces, paired, passed)).toHaveLength(90);
  expect(() => boundaryEvidence(traces, { ...paired, postgres: calls.slice(1) }, passed)).toThrow(/HTTP refusal/);
  expect(() => boundaryEvidence(traces, paired, { ...passed, sqlite: [] })).toThrow(/SDK assertion/);
  expect(() => boundaryEvidence(traces, paired, { ...passed, postgres: [...sdk, ...sdk] })).toThrow(/SDK assertion/);
});
