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
  for (const [phase, size] of Object.entries({ "5C": 84, "5E": 4, "5F": 6, "5N": 56 }))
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
