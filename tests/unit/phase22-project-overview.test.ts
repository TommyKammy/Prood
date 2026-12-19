import { describe, expect, it } from "vitest";
import {
  computeProjectOverviewDateSummary,
  deduplicateProjectOverviewRisks,
  isSafeExternalHttpUrl,
  PROJECT_TAB_KEYS,
  resolveProjectTabs,
} from "@prood/domain";
import { moveTab, toggleTab } from "../../apps/web/src/tab-controls.js";

describe("Phase 22 project overview domain & tab integration", () => {
  it("places overview at index 3 while keeping list, board, and timeline at 0..2", () => {
    expect(PROJECT_TAB_KEYS[0]).toBe("list");
    expect(PROJECT_TAB_KEYS[1]).toBe("board");
    expect(PROJECT_TAB_KEYS[2]).toBe("timeline");
    expect(PROJECT_TAB_KEYS[3]).toBe("overview");

    const initial = resolveProjectTabs([]);
    expect(initial.order).toEqual(PROJECT_TAB_KEYS);

    const moved = moveTab(initial, "overview", "list", false);
    expect(moved.order[0]).toBe("overview");

    const hidden = toggleTab(initial, "overview");
    expect(hidden.hidden).toContain("overview");
    const restored = toggleTab(hidden, "overview");
    expect(restored.hidden).not.toContain("overview");
  });

  it("allows only http and https external URLs within length bounds", () => {
    expect(isSafeExternalHttpUrl("https://example.com/docs")).toBe(true);
    expect(isSafeExternalHttpUrl("http://intranet.local:8080/spec")).toBe(true);
    expect(isSafeExternalHttpUrl("  https://example.com/trimmed  ")).toBe(true);

    expect(isSafeExternalHttpUrl("")).toBe(false);
    expect(isSafeExternalHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeExternalHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalHttpUrl("not-a-url")).toBe(false);
    expect(isSafeExternalHttpUrl(`https://example.com/${"a".repeat(2050)}`)).toBe(false);
  });

  it("separates explicit configured dates from inferred task dates", () => {
    const dates = computeProjectOverviewDateSummary("2026-12-01", "2027-01-31", [
      { startOn: "2026-12-10", dueOn: "2026-12-20" },
      { startOn: null, dueOn: "2026-12-05" },
      { startOn: "2026-12-15", dueOn: "2027-02-10" },
      { startOn: null, dueOn: null },
    ]);
    expect(dates).toEqual({
      explicitStartDate: "2026-12-01",
      explicitDueDate: "2027-01-31",
      inferredStartDate: "2026-12-05",
      inferredDueDate: "2027-02-10",
    });

    const empty = computeProjectOverviewDateSummary(null, null, []);
    expect(empty).toEqual({
      explicitStartDate: null,
      explicitDueDate: null,
      inferredStartDate: null,
      inferredDueDate: null,
    });
  });

  it("deduplicates overlapping blocked, overdue, and report concern risks per task", () => {
    const risks = deduplicateProjectOverviewRisks({
      blocked: [
        {
          taskId: "tsk_01",
          title: "Launch API",
          dueOn: "2026-12-01",
          blockerCount: 2,
          blockerTitles: ["Fix auth"],
          hasRestrictedBlocker: true,
        },
      ],
      overdue: [
        { taskId: "tsk_01", title: "Launch API", dueOn: "2026-12-01" },
        { taskId: "tsk_02", title: "Write docs", dueOn: "2026-12-02" },
      ],
      reportConcernTasks: [
        {
          taskId: "tsk_01",
          title: "Launch API",
          dueOn: "2026-12-01",
          reportWeek: "2026-12-18",
        },
      ],
      reportConcernTexts: [
        {
          reportId: "rep_01",
          reportWeek: "2026-12-18",
          text: "Staffing risk in Q1",
        },
        {
          reportId: "rep_02",
          reportWeek: "2026-12-11",
          text: "   ",
        },
      ],
    });

    expect(risks).toHaveLength(3);
    expect(risks[0]).toMatchObject({
      key: "task:tsk_01",
      kind: "task",
      taskId: "tsk_01",
      reasons: ["blocked", "overdue", "report_concern"],
      blockerCount: 2,
      blockerTitles: ["Fix auth"],
      hasRestrictedBlocker: true,
      reportWeek: "2026-12-18",
    });
    expect(risks[1]).toMatchObject({
      key: "task:tsk_02",
      kind: "task",
      taskId: "tsk_02",
      reasons: ["overdue"],
    });
    expect(risks[2]).toMatchObject({
      key: "report:rep_01",
      kind: "report_concern",
      detail: "Staffing risk in Q1",
      reasons: ["report_concern"],
    });
  });
});
