import { expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const { inventory, operations } = await import(pathToFileURL(resolve("scripts/assessment-counts.mjs")).href);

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
