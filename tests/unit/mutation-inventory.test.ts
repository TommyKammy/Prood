import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const script = resolve("scripts/mutation-inventory.mjs");

it("keeps the HTTP and MCP mutation inventory in sync", () => {
  execFileSync(process.execPath, [script, "--check"]);
});

const routes = ["PATCH /status", "MCP set_values"];
const review = { check: "任意", condition: "対象版を省略できる", routes };

// Use a miniature registry so negative tests never rewrite the repository's report.
function generate(groups: unknown[]) {
  const cwd = mkdtempSync(join(tmpdir(), "prood-inventory-"));
  try {
    const write = (path: string, text: string) => writeFileSync(join(cwd, path), text);
    for (const dir of ["apps/server/src/routes", "packages/integrations/mcp-sdk/src", "scripts", "docs"]) {
      mkdirSync(join(cwd, dir), { recursive: true });
    }
    write("apps/server/src/routes/example.ts", 'app.patch("/status", c => parse(c, ["expectedFieldVersion"]));');
    write("packages/integrations/mcp-sdk/src/tool-registry.ts",
      'defineTool({ name: "set_values", parameters: { expectedTaskVersion: optional }, annotations: { readOnlyHint: false } });');
    write("scripts/mutation-policies.json", JSON.stringify({ test: routes }));
    write("scripts/mutation-review.json", JSON.stringify(groups));
    const { status, stderr } = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
    const report = status === 0 ? readFileSync(join(cwd, "docs/mutation-inventory.md"), "utf8") : "";
    return { status, stderr, report };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("distinguishes version identifiers from mandatory version checks", () => {
  const { status, report } = generate([review]);
  expect(status).toBe(0);
  expect(report).toContain("任意 2件");
  expect(report.match(/\| ○ \| — \| test \| 既存更新 \| 任意 \|/g)).toHaveLength(2);
});

it.each([
  ["Missing mutation review", [{ ...review, routes: routes.slice(1) }]],
  ["Duplicate mutation review", [review, review]],
  ["Unmatched mutation reviews", [{ ...review, routes: [...routes, "MCP retired"] }]],
  ["Invalid mutation review", [{ ...review, check: "unknown" }]],
  ["Invalid mutation review", [{ ...review, condition: " " }]],
] as const)("rejects invalid inventory data (%s)", (message, groups) => {
  const { status, stderr } = generate([...groups]);
  expect(status).toBe(1);
  expect(stderr).toContain(message);
});
