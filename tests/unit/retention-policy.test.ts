import { expect, it } from "vitest";
import { retentionCutoffs } from "@prood/application";

it("uses UTC anniversaries and preserves distinct Feb 28/29 time boundaries", () => {
  const c = retentionCutoffs(new Date("2029-02-28T12:00:00Z"));
  expect(c.fiveYears).toBe("2024-02-28T12:00:00.000Z");
  expect(c.leapStart).toBe("2024-02-29T00:00:00.000Z");
  expect(c.leapEnd).toBe("2024-02-29T12:00:00.000Z");
  const leap = retentionCutoffs(new Date("2028-02-29T12:00:00Z"));
  expect(leap.fiveYears).toBe("2023-02-28T23:59:59.999Z");
  expect(leap.leapStart).toBeNull();
  expect(() => retentionCutoffs(new Date(NaN))).toThrow();
});
