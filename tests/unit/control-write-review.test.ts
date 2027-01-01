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
