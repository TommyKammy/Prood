import { expect, it } from "vitest";
import { formatDateInTimezone } from "@prood/domain";
import { applyRule } from "../../packages/features/workbench/browser/planner.js";

it("applies a personal rule once per due date at workspace midnight and respects later manual moves", () => {
  const items = [{ id: "tsk_a" as const, dueOn: "2026-12-15" }, { id: "tsk_b" as const, dueOn: null }];
  const target = { id: "today", name: "Today", tasks: [] as string[] };
  const other = { id: "other", name: "Later", tasks: ["tsk_a", "tsk_b"] };
  const plan = { groups: [target, other], rule: { target: target.id, days: 0 }, applied: [] as string[] };
  const day = (at: string) => formatDateInTimezone(new Date(at), "Asia/Tokyo");
  expect(applyRule(plan, items, day("2026-12-14T14:59:59Z"))).toBe(false);
  expect(applyRule(plan, items, day("2026-12-14T15:00:00Z"))).toBe(true);
  expect(other.tasks).toEqual(["tsk_b"]);
  expect(target.tasks).toEqual(["tsk_a"]);
  other.tasks.push(target.tasks.pop()!);
  expect(applyRule(plan, items, "2026-12-15")).toBe(false);
  expect(target.tasks).toEqual([]);
  items[0]!.dueOn = "2026-12-16";
  expect(applyRule(plan, items, "2026-12-16")).toBe(true);
  expect(target.tasks).toEqual(["tsk_a"]);
  expect(plan.applied).toEqual(["tsk_a_2026-12-16"]);
});
