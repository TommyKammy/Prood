import { expect, it } from "vitest";
import { japanDate, japanFiscalYear } from "@prood/domain";

it("changes month and fiscal year at midnight Japan time", () => {
  const before = new Date("2026-03-31T14:59:59.999Z");
  const after = new Date("2026-03-31T15:00:00Z");
  expect([japanDate(before), japanFiscalYear(before)]).toEqual(["2026-03-31", 2025]);
  expect([japanDate(after), japanFiscalYear(after)]).toEqual(["2026-04-01", 2026]);
});
