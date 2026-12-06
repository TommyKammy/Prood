import { describe, expect, it } from "vitest";
import { toAppliedTaskFilterDto } from "../../packages/application/src/work-helpers.js";
import {
  generateEntityId,
  isValidEntityId,
  matchesTaskFilter,
  MAX_PROJECT_SECTION_NAME_LENGTH,
  normalizeProjectSectionName,
  resolveTaskFilter,
  TASK_SECTION_NONE_TOKEN,
  type SectionId,
  type StatusId,
  type TaskFilterableTask,
} from "@prood/domain";

const USER_A = "usr_00000000000000000000000001";
const STATUS_TODO = "sts_00000000000000000000000001" as StatusId;
const SEC_A = "sec_00000000000000000000000001" as SectionId;
const SEC_B = "sec_00000000000000000000000002" as SectionId;

function makeTask(
  overrides: Partial<TaskFilterableTask> = {},
): TaskFilterableTask {
  return {
    statusId: STATUS_TODO,
    sectionId: null,
    assigneeId: null,
    dueOn: null,
    completedAt: null,
    parentTaskId: null,
    deletedAt: null,
    statusCategory: "todo",
    ...overrides,
  };
}

describe("Stage 4.5 PR 28 domain project sections & section filter", () => {
  it("generates and validates sec_* public entity IDs", () => {
    const id = generateEntityId("sec", 1_795_000_000_000, new Uint8Array(10).fill(7));
    expect(id.startsWith("sec_")).toBe(true);
    expect(isValidEntityId("sec", id)).toBe(true);
    expect(isValidEntityId("sts", id)).toBe(false);
    expect(isValidEntityId("sec", "sec_invalid")).toBe(false);
  });

  it("normalizes and bounds project section names", () => {
    expect(normalizeProjectSectionName("  Backlog  ")).toBe("Backlog");
    expect(
      normalizeProjectSectionName("x".repeat(MAX_PROJECT_SECTION_NAME_LENGTH)),
    ).toBe("x".repeat(MAX_PROJECT_SECTION_NAME_LENGTH));
    expect(
      normalizeProjectSectionName(
        "x".repeat(MAX_PROJECT_SECTION_NAME_LENGTH + 1),
      ),
    ).toBeNull();
    expect(normalizeProjectSectionName("")).toBeNull();
    expect(normalizeProjectSectionName("   \t\n ")).toBeNull();
    expect(normalizeProjectSectionName(123)).toBeNull();
    expect(normalizeProjectSectionName(null)).toBeNull();
  });

  it("resolves section filters (sec_*, none, dedupe, validation)", () => {
    const now = new Date("2026-12-06T00:00:00.000Z");

    const single = resolveTaskFilter(
      { section: SEC_A },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(single).toMatchObject({
      ok: true,
      filter: {
        section: {
          sectionIds: [SEC_A],
          includeNoSection: false,
        },
      },
    });
    if (single.ok) {
      expect(toAppliedTaskFilterDto(single.filter).section).toEqual([SEC_A]);
    }

    const combined = resolveTaskFilter(
      { section: [SEC_A, TASK_SECTION_NONE_TOKEN, SEC_A, SEC_B] },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(combined).toMatchObject({
      ok: true,
      filter: {
        section: {
          sectionIds: [SEC_A, SEC_B],
          includeNoSection: true,
        },
      },
    });
    if (combined.ok) {
      expect(toAppliedTaskFilterDto(combined.filter).section).toEqual([
        SEC_A,
        SEC_B,
        TASK_SECTION_NONE_TOKEN,
      ]);
    }

    const unfiltered = resolveTaskFilter(
      {},
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(unfiltered.ok).toBe(true);
    if (unfiltered.ok) {
      expect(unfiltered.filter.section).toBeNull();
      expect("section" in toAppliedTaskFilterDto(unfiltered.filter)).toBe(false);
    }

    const emptySectionParam = resolveTaskFilter(
      { section: "" },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(emptySectionParam.ok).toBe(true);
    if (emptySectionParam.ok) {
      expect(emptySectionParam.filter.section).toBeNull();
    }

    for (const invalid of ["invalid", STATUS_TODO, "sec_bad"]) {
      const res = resolveTaskFilter(
        { section: invalid },
        { now, timezone: "UTC", actorUserId: USER_A },
      );
      expect(res).toEqual({ ok: false, reason: "invalid_section" });
    }
  });

  it("matches tasks cleanly against section filters in pure domain predicate", () => {
    const now = new Date("2026-12-06T00:00:00.000Z");
    const taskSecA = makeTask({ sectionId: SEC_A });
    const taskSecB = makeTask({ sectionId: SEC_B });
    const taskNone = makeTask({ sectionId: null });

    const onlySecA = resolveTaskFilter(
      { section: SEC_A },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(onlySecA.ok).toBe(true);
    if (onlySecA.ok) {
      expect(matchesTaskFilter(taskSecA, onlySecA.filter)).toBe(true);
      expect(matchesTaskFilter(taskSecB, onlySecA.filter)).toBe(false);
      expect(matchesTaskFilter(taskNone, onlySecA.filter)).toBe(false);
    }

    const onlyNone = resolveTaskFilter(
      { section: TASK_SECTION_NONE_TOKEN },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(onlyNone.ok).toBe(true);
    if (onlyNone.ok) {
      expect(matchesTaskFilter(taskSecA, onlyNone.filter)).toBe(false);
      expect(matchesTaskFilter(taskNone, onlyNone.filter)).toBe(true);
    }

    const secBOrNone = resolveTaskFilter(
      { section: [SEC_B, TASK_SECTION_NONE_TOKEN] },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(secBOrNone.ok).toBe(true);
    if (secBOrNone.ok) {
      expect(matchesTaskFilter(taskSecA, secBOrNone.filter)).toBe(false);
      expect(matchesTaskFilter(taskSecB, secBOrNone.filter)).toBe(true);
      expect(matchesTaskFilter(taskNone, secBOrNone.filter)).toBe(true);
    }
  });
});
