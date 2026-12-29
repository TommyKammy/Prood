import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
// @ts-ignore -- standalone ESM inventory checker without declarations.
import { casesFor, verify } from "../../scripts/check-append-evidence.mjs";

const route = "POST /api/test";
const groups = [{ check: "追記", routes: [route] }];
const file = "tests/contracts/sample.test.ts";
const line = `| \`${route}\` | 追記 | [submits](../${file}) | 2 | 409 | Replay |`;
const cases = casesFor(groups, line);

it("requires a unique row of the right kind for each append, output and re-evaluation case", () => {
  for (const doc of ["", line + "\n" + line, line.replace("追記", "出力"), line.replace("| 2 |", "| 0 |")]) {
    expect(() => casesFor(groups, doc)).toThrow();
  }
  const inventory = JSON.parse(readFileSync("scripts/mutation-review.json", "utf8"));
  const doc = readFileSync("docs/mutation-append.md", "utf8");
  const rows = casesFor(inventory, doc);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(readFileSync(row.file, "utf8"), row.route).toContain(row.title);
});

it("cannot borrow successes or conflicts from other tests, routes, databases or race traces", () => {
  const success = [route, 201, file, "suite > submits"];
  const replay = [route, 200, file, "suite > submits"];
  const conflict = [route, 409, file, "suite > submits"];
  verify(cases, [success, replay, conflict], "sqlite");
  for (const unrelated of [
    [route, 200, file, "other > submits"],
    [route, 200, "another.test.ts", "suite > submits"],
    ["POST /other", 200, file, "suite > submits"],
    [route, [200, 201], file, "suite > submits"],
    [route, 500, file, "suite > submits"],
  ]) {
    expect(() => verify(cases, [success, unrelated, conflict], "postgres")).toThrow(/postgres/);
  }
  expect(() => verify(cases, [success, replay], "sqlite")).toThrow(/sqlite/);
});
