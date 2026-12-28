import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
// @ts-ignore -- standalone ESM script without declarations.
import { classify, evaluate, nativePairs, plan } from "../../scripts/mutation-race.mjs";

const route = "PATCH /api/test";
const groups = [{ check: "照合", routes: [route] }];
const row = (status: number, name: string) => [route, status, "tests/contracts/sample.test.ts", name];

it("targets a success after a verified conflict in the same test, counting only that route", () => {
  const target = plan(groups, [
    row(200, "setup"),
    ["guard:start", "g", "tests/contracts/sample.test.ts", "update"],
    row(409, "update"),
    ["guard:verified", "g", "tests/contracts/sample.test.ts", "update"],
    ["other", 200, "tests/contracts/sample.test.ts", "update"],
    row(200, "update"), row(200, "update"),
  ]);
  expect(target).toEqual({ [JSON.stringify([route, "tests/contracts/sample.test.ts", "update"])]: 2 });
});

it("fails closed for missing successes and ignores state and append routes", () => {
  expect(() => plan(groups, [row(409, "test")])).toThrow(/Missing successful fixtures/);
  expect(plan(["状態", "追記"].map(check => ({ check, routes: [route] })), [])).toEqual({});
});

it("accepts only a single winner or an explicit route-specific replay or no-op", () => {
  expect(classify(route, [409, 200])).toBe("409");
  expect(classify("DELETE /api/test", [200, 404])).toBe("404");
  expect(classify("MCP delete_task_recurrence", [200, 200, { deleted: true }, { deleted: false }])).toBe("deleted");
  expect(classify("MCP create_task_dependency",
    [200, 200, { idempotentReplay: false }, { idempotentReplay: true }])).toBe("idempotentReplay");
  for (const pair of [[200, 200], [409, 409], [200, 404], [200, 500], [200, 200, { deleted: true }, { deleted: false }]])
    expect(() => classify(route, pair)).toThrow();
  expect(() => classify("MCP delete_task_recurrence", [200, 200, { deleted: true }, { deleted: true }])).toThrow();
});

it("rejects missing, duplicate and misattributed concurrent samples", () => {
  const sample = [route, [200, 409], "a", "test"];
  const targets = { [JSON.stringify([route, "a", "test"])]: 1 };
  expect(evaluate(targets, [sample]).size).toBe(1);
  for (const records of [[], [sample, sample], [[route, [200, 409], "b", "test"]]])
    expect(() => evaluate(targets, records)).toThrow();
});

it("links a result in both databases for every versioned or conditional operation", () => {
  const inventory = JSON.parse(readFileSync("scripts/mutation-review.json", "utf8")) as {
    check: string; routes: string[];
  }[];
  const expected = inventory.filter(g => ["照合", "条件付"].includes(g.check)).flatMap(g => g.routes);
  const report = readFileSync("docs/mutation-races.md", "utf8");
  const routes = report.split("\n").filter(line => line.startsWith("| `")).map(line => {
    const [, entry, sqlite, postgres] = line.split("|").map(part => part.trim());
    const route = entry!.slice(1, -1);
    for (const cell of [sqlite, postgres]) {
      const match = /^\[(409|404|idempotentReplay|deleted|changed|個別試験)\]\(\.\.\/(tests\/contracts\/[\w-]+\.test\.ts)\)$/.exec(cell!);
      expect(match, line).toBeTruthy();
      expect(existsSync(match![2]!), cell).toBe(true);
      expect(match![1] === "個別試験", line).toBe(nativePairs.has(route));
    }
    return route;
  });
  expect(routes.sort()).toEqual(expected.sort());
});
