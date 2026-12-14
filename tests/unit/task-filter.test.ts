import { describe, expect, it } from "vitest";
import {
  addDaysToIsoDate,
  classifyTaskDueBucket,
  completionWeek,
  formatDateInTimezone,
  getDueBucketDateBounds,
  getTaskDueWeekBounds,
  isTaskCompleted,
  isValidIsoDate,
  matchesTaskDueFilter,
  matchesTaskFilter,
  resolveTaskFilter,
  TASK_ASSIGNEE_ME_TOKEN,
  TASK_ASSIGNEE_UNASSIGNED_TOKEN,
  TASK_COMPLETION_FILTERS,
  TASK_DUE_BUCKETS,
  TASK_STATUS_NONE_TOKEN,
  type ResolvedTaskFilter,
  type TaskFilterableTask,
} from "@prood/domain";

const USER_A = "usr_00000000000000000000000000";
const USER_B = "usr_00000000000000000000000001";
const STATUS_TODO = "sts_00000000000000000000000000";
const STATUS_DONE = "sts_00000000000000000000000001";
const STATUS_OTHER = "sts_00000000000000000000000002";

function makeFilter(
  overrides: Partial<ResolvedTaskFilter> = {},
): ResolvedTaskFilter {
  return {
    asOfDate: "2026-11-30",
    timezone: "UTC",
    status: null,
    section: null,
    assignee: null,
    createdBy: null,
    dueBuckets: [],
    taskKinds: [],
    completion: "all",
    includeSubtasks: true,
    ...overrides,
  };
}

function makeTask(
  overrides: Partial<TaskFilterableTask> = {},
): TaskFilterableTask {
  return {
    statusId: STATUS_TODO,
    assigneeId: USER_A,
    dueOn: "2026-11-30",
    completedAt: null,
    parentTaskId: null,
    deletedAt: null,
    statusCategory: "todo",
    ...overrides,
  };
}

describe("formatDateInTimezone", () => {
  it("formats the same instant deterministically per IANA time zone", () => {
    const now = new Date("2026-11-30T16:30:00.000Z");
    expect(formatDateInTimezone(now, "UTC")).toBe("2026-11-30");
    expect(formatDateInTimezone(now, "Asia/Tokyo")).toBe("2026-12-01");
    expect(formatDateInTimezone(now, "America/New_York")).toBe("2026-11-30");
  });

  it("switches dates at local midnight, not UTC midnight", () => {
    const tokyoLateUtc = new Date("2026-11-30T14:59:59.999Z");
    const tokyoNextDayUtc = new Date("2026-11-30T15:00:00.000Z");
    expect(formatDateInTimezone(tokyoLateUtc, "Asia/Tokyo")).toBe("2026-11-30");
    expect(formatDateInTimezone(tokyoNextDayUtc, "Asia/Tokyo")).toBe(
      "2026-12-01",
    );

    const nyLateUtc = new Date("2026-11-30T04:59:59.999Z");
    const nyNextDayUtc = new Date("2026-11-30T05:00:00.000Z");
    expect(formatDateInTimezone(nyLateUtc, "America/New_York")).toBe(
      "2026-11-29",
    );
    expect(formatDateInTimezone(nyNextDayUtc, "America/New_York")).toBe(
      "2026-11-30",
    );
  });

  it("handles US DST transitions without changing the calendar date", () => {
    // 2026-03-08 02:00 America/New_York springs forward to 03:00 EDT.
    expect(
      formatDateInTimezone(
        new Date("2026-03-08T06:59:59.999Z"),
        "America/New_York",
      ),
    ).toBe("2026-03-08");
    expect(
      formatDateInTimezone(
        new Date("2026-03-08T07:00:00.000Z"),
        "America/New_York",
      ),
    ).toBe("2026-03-08");

    // 2026-11-01 02:00 EDT falls back to 01:00 EST.
    expect(
      formatDateInTimezone(
        new Date("2026-11-01T05:30:00.000Z"),
        "America/New_York",
      ),
    ).toBe("2026-11-01");
    expect(
      formatDateInTimezone(
        new Date("2026-11-01T06:30:00.000Z"),
        "America/New_York",
      ),
    ).toBe("2026-11-01");
  });

  it("falls back to UTC for missing or invalid zones", () => {
    const now = new Date("2026-11-30T23:30:00.000Z");
    expect(formatDateInTimezone(now)).toBe("2026-11-30");
    expect(formatDateInTimezone(now, null)).toBe("2026-11-30");
    expect(formatDateInTimezone(now, "")).toBe("2026-11-30");
    expect(formatDateInTimezone(now, "Mars/Phobos")).toBe("2026-11-30");
    expect(formatDateInTimezone(now, "+09:00")).toBe("2026-11-30");
  });

  it("keeps leap-day dates for zones east of UTC", () => {
    expect(
      formatDateInTimezone(
        new Date("2028-02-28T16:00:00.000Z"),
        "Asia/Tokyo",
      ),
    ).toBe("2028-02-29");
  });
});

describe("isValidIsoDate", () => {
  it.each([
    ["2024-02-29", true],
    ["2028-02-29", true],
    ["2000-02-29", true],
    ["1900-02-28", true],
    ["1900-02-29", false],
    ["2025-02-29", false],
    ["2026-02-29", false],
    ["2026-04-31", false],
    ["2026-06-31", false],
    ["2026-09-31", false],
    ["2026-11-31", false],
    ["2026-13-01", false],
    ["2026-00-10", false],
    ["2026-01-00", false],
    ["2026-01-32", false],
    ["2026-1-01", false],
    ["26-01-01", false],
    ["2026/01/01", false],
    ["2026-01-01T00:00:00Z", false],
    ["", false],
  ])("validates %s as %s", (value, expected) => {
    expect(isValidIsoDate(value)).toBe(expected);
  });
});

describe("addDaysToIsoDate", () => {
  it("adds UTC calendar days across month, year, and leap boundaries", () => {
    expect(addDaysToIsoDate("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDaysToIsoDate("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysToIsoDate("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDaysToIsoDate("2024-02-28", 2)).toBe("2024-03-01");
    expect(addDaysToIsoDate("2025-02-28", 1)).toBe("2025-03-01");
    expect(addDaysToIsoDate("2026-03-08", 7)).toBe("2026-03-15");
  });

  it("supports negative offsets and zero", () => {
    expect(addDaysToIsoDate("2026-01-01", -1)).toBe("2025-12-31");
    expect(addDaysToIsoDate("2026-01-01", 0)).toBe("2026-01-01");
    expect(addDaysToIsoDate("2026-01-01", -366)).toBe("2024-12-31");
  });

  it("rejects invalid dates and non-integer offsets", () => {
    expect(() => addDaysToIsoDate("2026-02-29", 1)).toThrow(RangeError);
    expect(() => addDaysToIsoDate("not-a-date", 1)).toThrow(RangeError);
    expect(() => addDaysToIsoDate("2026-01-01", 1.5)).toThrow(RangeError);
  });

  it("exposes the same bounds used by the SQL filter", () => {
    expect(getDueBucketDateBounds("2026-11-30")).toEqual({
      today: "2026-11-30",
      next7DaysEnd: "2026-12-07",
    });
  });
});

describe("calendar week due filters", () => {
  it("uses the timeline's Sunday week boundary even across years and DST", () => {
    expect(getTaskDueWeekBounds("2026-12-26", "next_week")).toEqual({
      start: "2026-12-27", end: "2027-01-02",
    });
    expect(getTaskDueWeekBounds("2027-01-01", "this_week")).toEqual({
      start: "2026-12-27", end: "2027-01-02",
    });
    expect(getTaskDueWeekBounds("2026-03-08", "this_week")).toEqual({
      start: "2026-03-08", end: "2026-03-14",
    });
  });

  it("includes earlier days this week and distinguishes a rolling seven days", () => {
    const asOf = "2026-12-30";
    for (const [dueOn, thisWeek, nextWeek, nextSeven] of [
      [null, false, false, false],
      ["2026-12-26", false, false, false],
      ["2026-12-27", true, false, false],
      ["2026-12-30", true, false, false],
      ["2027-01-02", true, false, true],
      ["2027-01-03", false, true, true],
      ["2027-01-06", false, true, true],
      ["2027-01-07", false, true, false],
      ["2027-01-09", false, true, false],
      ["2027-01-10", false, false, false],
    ] as const) {
      expect(matchesTaskDueFilter(dueOn, asOf, "this_week")).toBe(thisWeek);
      expect(matchesTaskDueFilter(dueOn, asOf, "next_week")).toBe(nextWeek);
      expect(matchesTaskDueFilter(dueOn, asOf, "next_7_days")).toBe(nextSeven);
    }
  });

  it("combines week and bucket tokens with OR and other filters with AND", () => {
    const resolved = resolveTaskFilter(
      { dueBucket: ["none,next_week", "today", "next_week"], completion: "incomplete" },
      { now: new Date("2026-12-26T16:30:00Z"), timezone: "Asia/Tokyo", actorUserId: null },
    );
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(resolved.filter.asOfDate).toBe("2026-12-27");
    expect(resolved.filter.dueBuckets).toEqual(["today", "next_week", "none"]);
    const matches = (dueOn: string | null, done = false) =>
      matchesTaskFilter(makeTask({ dueOn, statusCategory: done ? "done" : "todo" }), resolved.filter);
    expect(matches("2026-12-27")).toBe(true);
    expect(matches("2026-12-28")).toBe(false);
    expect(matches("2027-01-03")).toBe(true);
    expect(matches("2027-01-03", true)).toBe(false);
    expect(matches(null)).toBe(true);
  });
});

describe("classifyTaskDueBucket", () => {
  const asOfDate = "2026-11-30";

  it.each([
    [null, "none"],
    ["2026-11-29", "overdue"],
    ["2026-11-30", "today"],
    ["2026-12-01", "next_7_days"],
    ["2026-12-07", "next_7_days"],
    ["2026-12-08", "later"],
    ["2027-01-01", "later"],
  ])("classifies %s as %s", (dueOn, expected) => {
    expect(classifyTaskDueBucket(dueOn, asOfDate)).toBe(expected);
  });

  it("partitions every date into exactly one of the five buckets", () => {
    const samples = [
      null,
      "2025-12-31",
      "2026-11-29",
      "2026-11-30",
      "2026-12-01",
      "2026-12-07",
      "2026-12-08",
      "2026-12-31",
      "2027-01-01",
    ];
    for (const sample of samples) {
      const bucket = classifyTaskDueBucket(sample, asOfDate);
      expect(TASK_DUE_BUCKETS).toContain(bucket);
      const matches = TASK_DUE_BUCKETS.filter(
        (candidate) => candidate === bucket,
      );
      expect(matches).toHaveLength(1);
    }
  });

  it("rejects an invalid as-of date", () => {
    expect(() => classifyTaskDueBucket("2026-11-30", "2026-02-29")).toThrow(
      RangeError,
    );
  });
});

describe("isTaskCompleted", () => {
  it("treats completedAt or a done status category as completed", () => {
    expect(isTaskCompleted({ completedAt: null }, null)).toBe(false);
    expect(isTaskCompleted({ completedAt: null }, "todo")).toBe(false);
    expect(isTaskCompleted({ completedAt: null }, "in_progress")).toBe(false);
    expect(isTaskCompleted({ completedAt: null }, "done")).toBe(true);
    expect(
      isTaskCompleted({ completedAt: "2026-11-30T00:00:00.000Z" }, "todo"),
    ).toBe(true);
    expect(
      isTaskCompleted({ completedAt: "2026-11-30T00:00:00.000Z" }, "done"),
    ).toBe(true);
  });
});

describe("resolveTaskFilter", () => {
  const now = new Date("2026-11-30T16:30:00.000Z");

  it("defaults to workspace-local as-of date, all completion, and subtasks", () => {
    const result = resolveTaskFilter(undefined, {
      now,
      timezone: "Asia/Tokyo",
      actorUserId: USER_A,
    });
    expect(result).toEqual({
      ok: true,
      filter: {
        asOfDate: "2026-12-01",
        timezone: "Asia/Tokyo",
        status: null,
        section: null,
        assignee: null,
        createdBy: null,
        dueBuckets: [],
        taskKinds: [],
        completion: "all",
        includeSubtasks: true,
      },
    });
  });

  it("falls back to UTC for invalid workspace zones", () => {
    const result = resolveTaskFilter({}, {
      now,
      timezone: "Mars/Phobos",
      actorUserId: USER_A,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.filter.asOfDate).toBe("2026-11-30");
      expect(result.filter.timezone).toBe("UTC");
    }
  });

  it("accepts explicit as-of dates and validates them", () => {
    const valid = resolveTaskFilter({ asOfDate: "2026-11-29" }, {
      now,
      timezone: "Asia/Tokyo",
      actorUserId: USER_A,
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.filter.asOfDate).toBe("2026-11-29");
    }

    for (const asOfDate of ["2026-02-29", "2026-04-31", "2026-1-1", "x"]) {
      expect(
        resolveTaskFilter({ asOfDate }, {
          now,
          timezone: "UTC",
          actorUserId: USER_A,
        }),
      ).toEqual({ ok: false, reason: "invalid_as_of_date" });
    }

    expect(
      resolveTaskFilter({ asOfDate: ["2026-11-29", "2026-11-30"] }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_as_of_date" });
  });

  it("accepts repeated agreeing scalar values", () => {
    const result = resolveTaskFilter(
      {
        asOfDate: ["2026-11-30", "2026-11-30"],
        completion: ["completed", "completed"],
        includeSubtasks: ["false", "false"],
      },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.filter.completion).toBe("completed");
      expect(result.filter.includeSubtasks).toBe(false);
    }
  });

  it("normalizes status ids, none, duplicates, and comma lists", () => {
    const result = resolveTaskFilter(
      { status: [`${STATUS_TODO},${STATUS_TODO}`, TASK_STATUS_NONE_TOKEN] },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(result).toEqual({
      ok: true,
      filter: expect.objectContaining({
        status: {
          statusIds: [STATUS_TODO],
          includeNoStatus: true,
        },
      }),
    });

    expect(
      resolveTaskFilter({ status: "bogus" }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_status" });

    expect(
      resolveTaskFilter({ status: "sts_not-a-real-id" }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_status" });
  });

  it("resolves assignee me, unassigned, and multiple ids", () => {
    const me = resolveTaskFilter(
      { assignee: [TASK_ASSIGNEE_ME_TOKEN, TASK_ASSIGNEE_UNASSIGNED_TOKEN] },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(me).toEqual({
      ok: true,
      filter: expect.objectContaining({
        assignee: {
          assigneeIds: [USER_A],
          includeUnassigned: true,
        },
      }),
    });

    const many = resolveTaskFilter(
      { assignee: `${USER_A},${USER_B}` },
      { now, timezone: "UTC", actorUserId: null },
    );
    expect(many.ok).toBe(true);
    if (many.ok) {
      expect(many.filter.assignee).toEqual({
        assigneeIds: [USER_A, USER_B],
        includeUnassigned: false,
      });
    }

    expect(
      resolveTaskFilter({ assignee: TASK_ASSIGNEE_ME_TOKEN }, {
        now,
        timezone: "UTC",
        actorUserId: null,
      }),
    ).toEqual({ ok: false, reason: "invalid_assignee" });

    expect(
      resolveTaskFilter({ assignee: "nobody" }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_assignee" });
  });

  it("validates and canonicalizes due buckets", () => {
    const result = resolveTaskFilter(
      { dueBucket: "later,none,overdue,overdue" },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(result).toEqual({
      ok: true,
      filter: expect.objectContaining({
        dueBuckets: ["overdue", "later", "none"],
      }),
    });

    expect(
      resolveTaskFilter({ dueBucket: "soon" }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_due_bucket" });
  });

  it("validates completion and includeSubtasks", () => {
    for (const completion of TASK_COMPLETION_FILTERS) {
      const result = resolveTaskFilter({ completion }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.filter.completion).toBe(completion);
      }
    }

    expect(
      resolveTaskFilter({ completion: "done" }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_completion" });

    expect(
      resolveTaskFilter({ completion: ["all", "completed"] }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_completion" });

    expect(
      resolveTaskFilter({ includeSubtasks: "yes" }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_include_subtasks" });

    expect(
      resolveTaskFilter({ includeSubtasks: ["true", "false"] }, {
        now,
        timezone: "UTC",
        actorUserId: USER_A,
      }),
    ).toEqual({ ok: false, reason: "invalid_include_subtasks" });

    const booleanInput = resolveTaskFilter(
      { includeSubtasks: false },
      { now, timezone: "UTC", actorUserId: USER_A },
    );
    expect(booleanInput.ok).toBe(true);
    if (booleanInput.ok) {
      expect(booleanInput.filter.includeSubtasks).toBe(false);
    }
  });
});

describe("matchesTaskFilter", () => {
  it("always excludes soft-deleted tasks", () => {
    expect(
      matchesTaskFilter(makeTask({ deletedAt: "2026-11-30T00:00:00.000Z" }), makeFilter()),
    ).toBe(false);
  });

  it("applies completion semantics for completedAt and done statuses", () => {
    const completedFilter = makeFilter({ completion: "completed" });
    const incompleteFilter = makeFilter({ completion: "incomplete" });

    expect(
      matchesTaskFilter(
        makeTask({ statusCategory: "todo", completedAt: "2026-11-30T00:00:00.000Z" }),
        completedFilter,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilter(
        makeTask({ statusCategory: "done", completedAt: null }),
        completedFilter,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilter(
        makeTask({ statusCategory: "todo", completedAt: null }),
        completedFilter,
      ),
    ).toBe(false);

    expect(
      matchesTaskFilter(
        makeTask({ statusCategory: "todo", completedAt: null }),
        incompleteFilter,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilter(
        makeTask({ statusCategory: "done", completedAt: null }),
        incompleteFilter,
      ),
    ).toBe(false);
    expect(
      matchesTaskFilter(
        makeTask({ statusCategory: "todo", completedAt: "2026-11-30T00:00:00.000Z" }),
        incompleteFilter,
      ),
    ).toBe(false);

    expect(matchesTaskFilter(makeTask(), makeFilter({ completion: "all" }))).toBe(
      true,
    );
  });

  it("matches status ids and the no-status token", () => {
    const statusFilter = makeFilter({
      status: { statusIds: [STATUS_TODO, STATUS_DONE], includeNoStatus: false },
    });
    expect(matchesTaskFilter(makeTask({ statusId: STATUS_TODO }), statusFilter)).toBe(
      true,
    );
    expect(matchesTaskFilter(makeTask({ statusId: STATUS_OTHER }), statusFilter)).toBe(
      false,
    );
    expect(matchesTaskFilter(makeTask({ statusId: null }), statusFilter)).toBe(
      false,
    );

    const withNone = makeFilter({
      status: { statusIds: [], includeNoStatus: true },
    });
    expect(matchesTaskFilter(makeTask({ statusId: null }), withNone)).toBe(true);
    expect(matchesTaskFilter(makeTask({ statusId: STATUS_TODO }), withNone)).toBe(
      false,
    );

    const todoOrNone = makeFilter({
      status: { statusIds: [STATUS_TODO], includeNoStatus: true },
    });
    expect(
      matchesTaskFilter(makeTask({ statusId: STATUS_TODO }), todoOrNone),
    ).toBe(true);
    expect(matchesTaskFilter(makeTask({ statusId: null }), todoOrNone)).toBe(true);
    expect(
      matchesTaskFilter(makeTask({ statusId: STATUS_DONE }), todoOrNone),
    ).toBe(false);
  });

  it("matches assignee ids and the unassigned token", () => {
    const assigneeFilter = makeFilter({
      assignee: { assigneeIds: [USER_A], includeUnassigned: false },
    });
    expect(
      matchesTaskFilter(makeTask({ assigneeId: USER_A }), assigneeFilter),
    ).toBe(true);
    expect(
      matchesTaskFilter(makeTask({ assigneeId: USER_B }), assigneeFilter),
    ).toBe(false);
    expect(
      matchesTaskFilter(makeTask({ assigneeId: null }), assigneeFilter),
    ).toBe(false);

    const unassignedOnly = makeFilter({
      assignee: { assigneeIds: [], includeUnassigned: true },
    });
    expect(matchesTaskFilter(makeTask({ assigneeId: null }), unassignedOnly)).toBe(
      true,
    );
    expect(
      matchesTaskFilter(makeTask({ assigneeId: USER_A }), unassignedOnly),
    ).toBe(false);

    const anyOf = makeFilter({
      assignee: { assigneeIds: [USER_B], includeUnassigned: true },
    });
    expect(matchesTaskFilter(makeTask({ assigneeId: null }), anyOf)).toBe(true);
    expect(matchesTaskFilter(makeTask({ assigneeId: USER_B }), anyOf)).toBe(true);
    expect(matchesTaskFilter(makeTask({ assigneeId: USER_A }), anyOf)).toBe(false);
  });

  it("matches each due bucket and boundary", () => {
    for (const bucket of TASK_DUE_BUCKETS) {
      const filter = makeFilter({ dueBuckets: [bucket] });
      const matching =
        bucket === "none"
          ? null
          : bucket === "overdue"
            ? "2026-11-29"
            : bucket === "today"
              ? "2026-11-30"
              : bucket === "next_7_days"
                ? "2026-12-07"
                : "2026-12-08";
      expect(matchesTaskFilter(makeTask({ dueOn: matching }), filter)).toBe(true);
    }

    const nextSeven = makeFilter({ dueBuckets: ["next_7_days"] });
    expect(matchesTaskFilter(makeTask({ dueOn: "2026-12-01" }), nextSeven)).toBe(
      true,
    );
    expect(matchesTaskFilter(makeTask({ dueOn: "2026-12-08" }), nextSeven)).toBe(
      false,
    );
    expect(matchesTaskFilter(makeTask({ dueOn: null }), nextSeven)).toBe(false);
  });

  it("excludes subtasks when includeSubtasks is false", () => {
    const topOnly = makeFilter({ includeSubtasks: false });
    expect(
      matchesTaskFilter(
        makeTask({ parentTaskId: "tsk_00000000000000000000000000" }),
        topOnly,
      ),
    ).toBe(false);
    expect(matchesTaskFilter(makeTask({ parentTaskId: null }), topOnly)).toBe(true);
    expect(
      matchesTaskFilter(
        makeTask({ parentTaskId: "tsk_00000000000000000000000000" }),
        makeFilter({ includeSubtasks: true }),
      ),
    ).toBe(true);
  });

  it("combines all dimensions conjunctively", () => {
    const filter = makeFilter({
      completion: "incomplete",
      status: { statusIds: [STATUS_TODO], includeNoStatus: false },
      assignee: { assigneeIds: [], includeUnassigned: true },
      dueBuckets: ["next_7_days"],
      includeSubtasks: false,
    });

    expect(
      matchesTaskFilter(
        makeTask({
          statusId: STATUS_TODO,
          assigneeId: null,
          dueOn: "2026-12-05",
          parentTaskId: null,
          statusCategory: "todo",
        }),
        filter,
      ),
    ).toBe(true);

    const patches: Array<Partial<TaskFilterableTask>> = [
      { statusId: STATUS_DONE },
      { assigneeId: USER_A },
      { dueOn: "2026-12-08" },
      { parentTaskId: "tsk_00000000000000000000000000" },
      { completedAt: "2026-11-30T00:00:00.000Z" },
      { deletedAt: "2026-11-30T00:00:00.000Z" },
    ];
    for (const patch of patches) {
      expect(
        matchesTaskFilter(
          makeTask({
            statusId: STATUS_TODO,
            assigneeId: null,
            dueOn: "2026-12-05",
            parentTaskId: null,
            statusCategory: "todo",
            ...patch,
          }),
          filter,
        ),
      ).toBe(false);
    }
  });
});

describe("completion week in the workspace timezone", () => {
  it("uses local Sunday boundaries across a year change and never infers a missing timestamp", () => {
    const week = completionWeek("2027-01-01", "Asia/Tokyo");
    expect(week).toMatchObject({ start: "2026-12-27", end: "2027-01-02" });
    expect(week.includes("2026-12-26T14:59:59.999Z")).toBe(false);
    expect(week.includes("2026-12-26T15:00:00.000Z")).toBe(true);
    expect(week.includes("2027-01-02T14:59:59.999Z")).toBe(true);
    expect(week.includes("2027-01-02T15:00:00.000Z")).toBe(false);
    expect(week.includes(null)).toBe(false);
    expect(week.includes("bad")).toBe(false);
  });

  it("allows the length of a week to change over daylight saving time", () => {
    const week = completionWeek("2026-03-08", "America/New_York");
    expect(week.includes("2026-03-08T04:59:59Z")).toBe(false);
    expect(week.includes("2026-03-08T05:00:00Z")).toBe(true);
    expect(week.includes("2026-03-15T03:59:59Z")).toBe(true);
    expect(week.includes("2026-03-15T04:00:00Z")).toBe(false);
  });
});
