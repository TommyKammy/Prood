import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const { writeScope, renderScope } = await import(pathToFileURL(resolve("scripts/control-applicability.mjs")).href);
const rows = writeScope() as Array<{
  key: string; category: string; retry: string; comparison: string; scopeTest: boolean; audits: string[];
}>;

it("keeps the reviewed applicability table synchronized with both inventories", () => {
  expect(new Set(rows.map(row => row.key)).size).toBe(229);
  expect(rows.filter(row => row.category === "http-write")).toHaveLength(187);
  expect(rows.filter(row => row.category === "mcp-write")).toHaveLength(42);
  expect(renderScope(rows)).toBe(readFileSync("docs/issue199-5n6-operations.md", "utf8"));
});

it("separates dedicated submission identifiers from ordinary retries and source versions", () => {
  const retry = (key: string) => rows.find(row => row.key === key)?.retry;
  expect(retry("POST /api/webhooks/github/:webhookId")).toBe("配送ID");
  expect(retry("POST /api/v1/workspaces/:workspaceId/requests")).toBe("フォームkey");
  expect(retry("POST /api/integrations/v1/tasks/:id/source-state")).toBe("元記録版");
  expect(retry("POST /api/v1/tasks/:taskRef/timeline/comments")).toBe("submissionId");
  expect(rows.filter(row => !row.retry.startsWith("再判定") && row.retry !== "元記録版")).toHaveLength(46);
});

it("does not treat a scope test, session failure or unrelated rejection as business permission evidence", () => {
  expect(rows.filter(row => row.scopeTest)).toHaveLength(35);
  expect(rows.filter(row => row.comparison === "認証のみ")).toHaveLength(2);
  expect(rows.filter(row => row.comparison === "他の拒否").map(row => row.key).sort()).toEqual([
    "POST /api/v1/workspaces/:workspaceId/business-apps",
    "POST /api/worker/oauth/token",
  ]);
  expect(rows.filter(row => row.comparison === "個別照合")).toHaveLength(22);
  expect(rows.filter(row => !row.audits.length)).toHaveLength(80);
});

it("requires both databases to compare the priority replay cases in their designated tests", async () => {
  const { replayChecks, missingReplays } = await import(pathToFileURL(resolve("scripts/control-replay-checks.mjs")).href);
  const checks = replayChecks as { key: string; file: string; title: string; code: number; audit?: string | false }[];
  const priority = rows.filter(row => !row.retry.startsWith("再判定") && row.retry !== "元記録版" &&
    row.comparison !== "403/404あり");
  expect(checks).toHaveLength(23);
  expect(checks.map(c => c.key).sort()).toEqual(priority.map(r => r.key).sort());
  const records = new Map(checks.map(({ key, file, title, code, audit }) => {
    const status = (db: string) => ({ [code]: { comparisons: [{
      audit, file: "tests/" + file + ".test.ts", title: "suite (" + db + ") > " + title,
    }] } });
    return [key, { sqlite: status("sqlite"), postgres: status("postgres") }];
  }));
  expect(missingReplays(records)).toEqual([]);
  expect(checks.filter(c => typeof c.audit === "string")).toHaveLength(15);
  for (const check of checks.filter(c => c.audit !== undefined)) {
    const comparison = records.get(check.key)!.sqlite[check.code]!.comparisons[0]!;
    comparison.audit = undefined;
    expect(missingReplays(records)).toEqual([check]);
    comparison.audit = check.audit;
  }
  const [first, second] = checks;
  records.delete(first!.key);
  records.get(second!.key)!.postgres[second!.code]!.comparisons[0]!.title = "unrelated";
  expect(missingReplays(records)).toEqual([first, second]);
});

it("requires paired state and explicit audit checks for all 57 response-only operations", async () => {
  const load = (name: string) => import(pathToFileURL(resolve("scripts", name + ".mjs")).href);
  const { cohorts } = await load("rejection-contracts");
  const { permissionChecks } = await load("control-permission-checks");
  const { missingComparisons } = await load("control-replay-checks");
  type Check = { key: string; file: string; title: string; code: number; audit: string | false };
  const checks: (Check & { phase: string })[] = permissionChecks;
  const historical = checks.filter(c => c.phase === "5N-12b");
  expect(checks.filter(c => c.phase === "5N-15b").map(c => [c.key, c.code, c.audit])).toEqual([
    ["POST /api/v1/projects/:projectId/automation/:rule", 403, "automation.decide.denied"],
    ["POST /api/v1/workspaces/:workspaceId/ai/search-assist", 404, "ai.search_assist.denied"],
  ]);
  const original = readFileSync("docs/issue199-5n9-operations.md", "utf8").split("\n")
    .filter(line => line.includes("| 応答のみ |")).map(line => line.split("`")[1]);
  expect(original).toHaveLength(57);
  expect([...cohorts["5N-12a"].map(([key]: string[]) => key), ...historical.map(c => c.key)].sort())
    .toEqual(original.sort());
  expect(historical).toHaveLength(50);
  expect(checks.filter(c => c.phase === "5N-15d")).toHaveLength(28);
  expect(checks.filter(c => c.phase === "5N-15e")).toHaveLength(22);
  // 5N-13: only the 14 hidden-target cases and three dedicated worker
  // receipts may omit a denial outbox record. Keep the historical 5N-9 list intact.
  expect(historical.filter(c => c.code === 404 && c.audit === false)).toHaveLength(14);
  expect(historical.filter(c => c.code === 403 && c.audit === false).map(c => c.key).sort()).toEqual([
    "POST /api/v1/workspaces/:workspaceId/tasks/:id/worker",
    "POST /api/v1/workspaces/:workspaceId/workers/extend",
    "POST /api/v1/workspaces/:workspaceId/workers/register",
  ]);
  for (const check of checks) {
    if (check.key === "POST /api/worker/oauth/token") expect(check.code).toBe(401);
    else expect([403, 404]).toContain(check.code);
    expect(check.audit === false || Boolean(check.audit)).toBe(true);
    const assertion = { file: "tests/" + check.file + ".test.ts", title: check.title, audit: check.audit };
    const status = { [check.code]: { comparisons: [assertion] } };
    const pair = (other: unknown) => new Map([[check.key, { sqlite: status, postgres: other }]]);
    expect(missingComparisons(pair(status), [check])).toEqual([]);
    expect(missingComparisons(pair({}), [check])).toEqual([check]);
    const unverified = { [check.code]: { comparisons: [{ ...assertion, audit: undefined }] } };
    expect(missingComparisons(pair(unverified), [check])).toEqual([check]);
  }
});

it("does not substitute one 403 comparison for a different audit condition on the same MCP call", async () => {
  const { permissionChecks } = await import(pathToFileURL(resolve("scripts/control-permission-checks.mjs")).href);
  const { missingComparisons } = await import(pathToFileURL(resolve("scripts/control-replay-checks.mjs")).href);
  const key = "MCP apply_project_template";
  type Check = { key: string; file: string; title: string; code: number; audit: string | false };
  const checks = (permissionChecks as Check[]).filter(c => c.key === key);
  expect(checks.map(c => c.code)).toEqual([403, 403]);
  const [outside, member] = checks;
  const observed = (cases: Check[]) => ({
    403: { comparisons: cases.map(c => ({ file: "tests/" + c.file + ".test.ts", title: c.title, audit: c.audit })) },
  });
  const missing = (left: Check[], right: Check[]) => missingComparisons(
    new Map([[key, { sqlite: observed(left), postgres: observed(right) }]]), checks,
  );
  expect(missing(checks, checks)).toEqual([]);
  expect(missing([outside!], checks)).toEqual([member]);
  expect(missing(checks, [member!])).toEqual([outside]);
  expect(missing([member!], [outside!])).toEqual(checks);
});
