import { expect, it } from "vitest";
// @ts-ignore -- standalone ESM script without declarations.
import { plan } from "../../scripts/mutation-race.mjs";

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
