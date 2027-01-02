import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { sessionWrites } from "../contracts/control-http-session.js";

const script = (name: string) => import(pathToFileURL(resolve("scripts", name + ".mjs")).href);
const { rejectionPlan, assessRejection } = await script("rejection-evidence");
const { contracts } = await script("control-contracts");
const { cohorts } = await script("rejection-contracts");

it("retains each historical cohort and both publication outcomes", () => {
  const plan = rejectionPlan(contracts, cohorts, sessionWrites) as { phase: string; event: string; code: number }[];
  for (const [phase, size] of Object.entries({ "5C": 84, "5E": 4, "5F": 6, "5N": 56, "5N-10": 8, "5N-11": 6, "5N-12a": 7, "5N-13": 1, "5N-15a": 4 }))
    expect(plan.filter(c => c.phase === phase)).toHaveLength(size);
  expect(plan.filter(c => c.event === "automation.rule.publish.denied").map(c => c.code).sort()).toEqual([409, 422]);
});

it("rejects duplicate, unregistered and unclassified requirements", () => {
  const key = "POST /example";
  const rules = [[key, "example.denied", 403]];
  const catalog = [[key, "contracts/example", "rejects", ["example.denied"]]];
  expect(() => rejectionPlan(catalog, {}, [])).toThrow("Classify rejection");
  expect(() => rejectionPlan(catalog, { test: rules.concat(rules) }, [])).toThrow("Duplicate");
  expect(() => rejectionPlan(catalog, { test: [[...rules[0]!, "other"]] }, [])).toThrow("Unknown");
});

it("requires the same full test on both DBs throughout the evidence chain", () => {
  const check = { file: "contracts/example", title: "rejects", code: 400, event: "example.denied" };
  const entry = (db: string, name = "A") => ({
    file: "tests/contracts/example.test.ts", title: "suite [" + db + "] > rejects " + name, event: check.event,
  });
  const status = (db: string) => ({ 400: { comparisons: [entry(db)], audits: [entry(db)] } });
  const row = { sqlite: status("sqlite"), postgres: status("postgres") };
  const calls = { sqlite: [entry("sqlite")], postgres: [entry("postgres")] };
  expect(assessRejection(check, row, calls)).toBe("verified");
  expect(assessRejection({ ...check, mode: "guest" }, row, calls)).toBe("request");
  expect(assessRejection({ ...check, event: "other" }, row, calls)).toBe("audit");
  row.sqlite[400].audits = [entry("sqlite", "B")];
  row.postgres[400].audits = [entry("postgres", "B")];
  expect(assessRejection(check, row, calls)).toBe("audit");
  row.sqlite[400].comparisons = row.sqlite[400].audits;
  row.postgres[400].comparisons = row.postgres[400].audits;
  expect(assessRejection(check, row, calls)).toBe("comparison");
  calls.sqlite = [entry("sqlite", "B")];
  expect(assessRejection(check, row, calls)).toBe("request");
});

it("retains the reviewed success cases and distinguishes creation from lookup", async () => {
  const { successPlan } = await script("rejection-evidence");
  const plan = successPlan(contracts) as { key: string; code: number }[];
  expect(new Set(plan.map(c => c.key)).size).toBe(16);
  expect(plan.filter(c => c.code === 201).map(c => c.key).sort()).toEqual([
    "POST /api/v1/tasks/:taskRef/copy", "POST /api/v1/workspaces/:workspaceId/business-apps",
  ]);
  expect(() => successPlan([["GET /x", "contracts/x", "case", [], { successCode: 404 }]])).toThrow();
});

it("does not substitute a setup call or a different database case for the reviewed success test", async () => {
  const { pairedSuccess, successPlan } = await script("rejection-evidence");
  const [check] = successPlan([["GET /x", "contracts/primary", "rejects", [], {
    successCode: 200, alsoFile: "contracts/other", also: ["reads"],
  }]]);
  const entry = (db: string) => ({ file: "tests/contracts/other.test.ts", title: "suite (" + db + ") > reads A" });
  const sqlite = [entry("sqlite")];
  expect(pairedSuccess(check, { sqlite, postgres: [entry("postgres")] })).toBe(true);
  for (const postgres of [
    [], [{ ...entry("postgres"), title: "suite (postgres) > reads B" }],
    [{ ...entry("postgres"), file: "tests/contracts/primary.test.ts" }],
  ]) expect(pairedSuccess(check, { sqlite, postgres })).toBe(false);
});
