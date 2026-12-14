import { expect, it } from "vitest";
import { workloadHours } from "@prood/domain";

it("uses workdays without moving a deadline, and preserves hundredths across the year boundary", () => {
  const weeks = (hours: number, start: string | null, due: string | null, spread = true) =>
    (["this_week", "next_week"] as const).map(week => workloadHours(hours, start, due, "2026-12-28", week, spread));
  expect(weeks(12, "2026-12-28", "2027-01-04")).toEqual([10, 2]);
  expect(weeks(12, "2026-12-28", "2027-01-04", false)).toEqual([0, 12]);
  expect(weeks(0.05, "2026-12-28", "2027-01-04")).toEqual([0.04, 0.01]);
  expect(weeks(3, "2027-01-02", "2027-01-03")).toEqual([0, 3]);
  expect(weeks(6, null, "2027-01-03")).toEqual([0, 6]);
  expect(weeks(8, "2026-12-29", null)).toEqual([0, 0]);
  expect(workloadHours(8, null, null, "2026-12-28", "none", true)).toBe(8);
});
