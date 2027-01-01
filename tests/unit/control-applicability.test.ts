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
  expect(rows.filter(row => row.comparison === "認証のみ")).toHaveLength(44);
  expect(rows.filter(row => row.comparison === "他の拒否").map(row => row.key).sort()).toEqual([
    "POST /api/v1/projects/:projectId/automation/:rule",
    "POST /api/v1/workspaces/:workspaceId/ai/search-assist",
    "POST /api/v1/workspaces/:workspaceId/business-apps",
  ]);
  expect(rows.filter(row => row.comparison === "個別照合")).toHaveLength(108);
  expect(rows.filter(row => !row.audits.length)).toHaveLength(83);
});
