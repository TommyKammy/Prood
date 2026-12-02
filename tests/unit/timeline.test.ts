import { describe, expect, it } from "vitest";
import {
  addDaysToIsoDate,
  computeCriticalPath,
  dayNumberToIsoDate,
  dependencyEdgeKey,
  diffIsoDays,
  isoDateToDayNumber,
  isValidTaskDateRange,
  resolveTaskSpanDays,
  wouldCreateDependencyCycle,
} from "@prood/domain";

describe("Stage 3 PR 19 schedule & dependency domain logic", () => {
  it("handles location-agnostic civil date arithmetic across leap years and month boundaries", () => {
    expect(isoDateToDayNumber("1970-01-01")).toBe(0);
    expect(dayNumberToIsoDate(0)).toBe("1970-01-01");
    expect(addDaysToIsoDate("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDaysToIsoDate("2026-02-28", 1)).toBe("2026-03-01");
    expect(diffIsoDays("2026-12-01", "2026-12-10")).toBe(9);
    expect(diffIsoDays("2026-12-10", "2026-12-01")).toBe(-9);
  });

  it("validates non-inverted task date ranges and rejects malformed or inverted dates", () => {
    expect(isValidTaskDateRange(null, null)).toBe(true);
    expect(isValidTaskDateRange("2026-12-01", null)).toBe(true);
    expect(isValidTaskDateRange(null, "2026-12-01")).toBe(true);
    expect(isValidTaskDateRange("2026-12-01", "2026-12-01")).toBe(true);
    expect(isValidTaskDateRange("2026-12-01", "2026-12-05")).toBe(true);
    expect(isValidTaskDateRange("2026-12-06", "2026-12-05")).toBe(false);
    expect(isValidTaskDateRange("2026-02-29", "2026-03-01")).toBe(false);
    expect(isValidTaskDateRange("2026-12-01", "2026-13-01")).toBe(false);
  });

  it("detects self-loops, 2-node cycles, and multi-hop cycles while allowing diamonds", () => {
    expect(wouldCreateDependencyCycle([], "A", "A")).toBe(true);

    const edges = [
      { blockerTaskId: "A", blockedTaskId: "B" },
      { blockerTaskId: "B", blockedTaskId: "C" },
    ];
    expect(wouldCreateDependencyCycle(edges, "B", "A")).toBe(true);
    expect(wouldCreateDependencyCycle(edges, "C", "A")).toBe(true);
    // Diamond A -> D -> C is acyclic
    expect(wouldCreateDependencyCycle(edges, "A", "D")).toBe(false);
    expect(
      wouldCreateDependencyCycle(
        [...edges, { blockerTaskId: "A", blockedTaskId: "D" }],
        "D",
        "C",
      ),
    ).toBe(false);
  });

  it("computes critical path and detects schedule-violated edges", () => {
    const tasks = [
      { id: "A", startOn: "2026-12-01", dueOn: "2026-12-03" }, // 3d
      { id: "B", startOn: "2026-12-04", dueOn: "2026-12-08" }, // 5d
      { id: "C", startOn: "2026-12-09", dueOn: "2026-12-10" }, // 2d -> chain A->B->C = 10d
      { id: "D", startOn: "2026-12-01", dueOn: "2026-12-02" }, // 2d
      { id: "E", startOn: "2026-12-01", dueOn: "2026-12-04" }, // 4d -> chain D->E = 6d, violated (starts 12-01 < D end 12-02)
      { id: "F", startOn: "2026-12-01", dueOn: "2026-12-20" }, // isolated 20d (no dependency edges)
    ];
    const edges = [
      { blockerTaskId: "A", blockedTaskId: "B" },
      { blockerTaskId: "B", blockedTaskId: "C" },
      { blockerTaskId: "D", blockedTaskId: "E" },
    ];

    expect(resolveTaskSpanDays(tasks[0]!)).toMatchObject({ durationDays: 3 });
    expect(resolveTaskSpanDays({ startOn: null, dueOn: null })).toBeNull();

    const cp = computeCriticalPath(tasks, edges);
    expect(cp.totalDurationDays).toBe(10);
    expect(Array.from(cp.criticalTaskIds).sort()).toEqual(["A", "B", "C"]);
    expect(Array.from(cp.criticalEdgeKeys).sort()).toEqual([
      dependencyEdgeKey("A", "B"),
      dependencyEdgeKey("B", "C"),
    ]);
    expect(Array.from(cp.violatedEdgeKeys)).toEqual([
      dependencyEdgeKey("D", "E"),
    ]);
  });
});
