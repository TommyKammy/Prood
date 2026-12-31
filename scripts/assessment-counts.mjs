// The source-to-document checks in project-profile, mutation-inventory and
// audit-inventory run alongside this join. Do not count middleware as endpoints.
import { readFileSync } from "node:fs";
const read = path => readFileSync(path, "utf8");

export function operations(entries, profile, reviews) {
  const writes = new Map(reviews.flatMap(group => group.routes.map(key => [key, group.check])));
  const seen = new Set();
  const rows = [];
  function add(key, category) {
    if (seen.has(key)) throw Error("Duplicate operation: " + key);
    seen.add(key);
    const mutation = writes.get(key);
    if (["http-write", "mcp-write"].includes(category) !== Boolean(mutation)) throw Error("Check mutation classification: " + key);
    rows.push({ key, category, mutation });
  }
  for (const [, section, block] of entries.matchAll(/^## (.+)\n\n```text\n([\s\S]*?)\n```/gm)) {
    for (const line of block.split("\n").filter(Boolean)) {
      const [verbs, path] = line.split(" ");
      for (const method of verbs.split(",")) {
        if (section === "Worker") add("Worker " + line, "worker");
        else if (section === "MCP") {
          if (!/^prood:(read|write)$/.test(path)) throw Error("Unexpected scope: " + line);
          add("MCP " + method, path === "prood:write" ? "mcp-write" : "mcp-read");
        } else if (method === "USE" || method === "ROUTE") continue;
        else if (method === "GET") add("GET " + path,
          path === "/api/v1/workspaces/:workspaceId/events" ? "sse" : section === "index.ts" ? "shell" : "http-read");
        else if (method === "POST" && path === "/api/integrations/oauth/token") add(method + " " + path, "token");
        else if (method === "ALL") add("ALL " + path, "transport");
        else if (/^(POST|PUT|PATCH|DELETE)$/.test(method)) add(method + " " + path, "http-write");
        else throw Error("Unclassified: " + line);
      }
    }
  }
  for (const [, cmd] of profile.split("#### CLI")[1].split("####")[0].matchAll(/^\| `([^`]+)` \|/gm)) add("CLI " + cmd, "cli");
  for (const key of writes.keys()) if (!seen.has(key)) throw Error("Missing registration: " + key);
  return rows;
}

export function inventory() {
  const rows = operations(read("docs/entry-points.md"), read("docs/project-profile.md"), JSON.parse(read("scripts/mutation-review.json")));
  const events = [...read("docs/audit-inventory.md").matchAll(/^\| `([^`]+)` \|/gm)].map(m => m[1]);
  if (!events.length || !rows.some(r => r.category === "cli")) throw Error("Incomplete inventory");
  return { rows, events };
}
