import { expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const { inventory, operations, joinContracts, verifyPending } = await import(pathToFileURL(resolve("scripts/assessment-counts.mjs")).href);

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
