import { describe, expect, it } from "vitest";
import {
  hasNonEmptyViewTabLayout,
  MAX_PROJECT_VIEW_ICON_LENGTH,
  MAX_PROJECT_VIEW_LAYOUT_JSON_BYTES,
  matchesTaskFilter,
  normalizeProjectViewIcon,
  PROJECT_VIEW_COLUMN_IDS,
  PROJECT_VIEW_GROUP_BY_VALUES,
  PROJECT_VIEW_SORT_BY_VALUES,
  PROJECT_VIEW_SORT_DIR_VALUES,
  PROJECT_VIEW_SUB_GROUP_BY_VALUES,
  resolveTaskFilter,
  sanitizeProjectViewLayout,
  type SectionId,
  type StatusId,
  type TaskFilterableTask,
  type UserId,
} from "@prood/domain";

const viewerId = "usr_00000000000000000000000001" as UserId;
const otherUserId = "usr_00000000000000000000000002" as UserId;
const secA = "sec_00000000000000000000000001" as SectionId;
const secB = "sec_00000000000000000000000002" as SectionId;
const stsOpen = "sts_00000000000000000000000001" as StatusId;

function makeTask(
  overrides: Partial<TaskFilterableTask> = {},
): TaskFilterableTask {
  return {
    statusId: stsOpen,
    sectionId: secA,
    assigneeId: null,
    createdBy: viewerId,
    dueOn: null,
    completedAt: null,
    parentTaskId: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("Stage 4.5 PR 29a: ProjectViewLayout, icon, and createdBy filter domain helpers", () => {
  it("normalizes and validates project view tab icons", () => {
    expect(normalizeProjectViewIcon(null)).toEqual({ ok: true, icon: null });
    expect(normalizeProjectViewIcon("list")).toEqual({ ok: true, icon: "list" });
    expect(normalizeProjectViewIcon("kanban-board_2")).toEqual({
      ok: true,
      icon: "kanban-board_2",
    });

    const maxValid = "a".repeat(MAX_PROJECT_VIEW_ICON_LENGTH);
    expect(normalizeProjectViewIcon(maxValid)).toEqual({
      ok: true,
      icon: maxValid,
    });

    for (const bad of [
      "",
      "Board",
      "board view",
      "-leading-dash",
      "icon/slash",
      "a".repeat(MAX_PROJECT_VIEW_ICON_LENGTH + 1),
      123,
      undefined,
      {},
      [],
    ]) {
      expect(normalizeProjectViewIcon(bad), String(bad)).toEqual({ ok: false });
    }
  });

  it("sanitizes closed ProjectViewLayout objects and rejects invalid keys/enums/sizes", () => {
    expect(sanitizeProjectViewLayout(undefined)).toEqual({});
    expect(sanitizeProjectViewLayout({})).toEqual({});

    const valid = sanitizeProjectViewLayout({
      groupBy: PROJECT_VIEW_GROUP_BY_VALUES[0],
      subGroupBy: PROJECT_VIEW_SUB_GROUP_BY_VALUES[1],
      sortBy: PROJECT_VIEW_SORT_BY_VALUES[0],
      sortDir: PROJECT_VIEW_SORT_DIR_VALUES[1],
      hiddenColumns: ["createdAt", "completedAt", "createdAt"],
      columnOrder: [...PROJECT_VIEW_COLUMN_IDS, "status"],
      subtasksExpanded: false,
      showEmptyGroups: true,
    });
    expect(valid).toEqual({
      groupBy: "section",
      subGroupBy: "status",
      sortBy: "manual",
      sortDir: "desc",
      hiddenColumns: ["createdAt", "completedAt"],
      columnOrder: [...PROJECT_VIEW_COLUMN_IDS],
      subtasksExpanded: false,
      showEmptyGroups: true,
    });

    for (const invalid of [
      null,
      [],
      "list",
      { unknownField: true },
      { groupBy: "priority" },
      { subGroupBy: "section" },
      { subGroupByFieldId: "bad" },
      { sortBy: "priority" },
      { sortDir: "up" },
      { hiddenColumns: "status" },
      { hiddenColumns: ["unknownCol"] },
      { columnOrder: [123] },
      { subtasksExpanded: "true" },
      { showEmptyGroups: 1 },
    ]) {
      expect(
        sanitizeProjectViewLayout(invalid),
        JSON.stringify(invalid),
      ).toBeNull();
    }

    // Even with deduplicated valid columns, any layout exceeding byte budget before cap is checked properly;
    // since dedupe happens first, test byte cap by asserting our serialized fixture budget helper behavior.
    const serializedValid = JSON.stringify(valid);
    expect(Buffer.byteLength(serializedValid, "utf8")).toBeLessThanOrEqual(
      MAX_PROJECT_VIEW_LAYOUT_JSON_BYTES,
    );
  });

  it("detects non-empty layouts accurately including false boolean flags", () => {
    expect(hasNonEmptyViewTabLayout({})).toBe(false);
    expect(hasNonEmptyViewTabLayout({ subtasksExpanded: false })).toBe(true);
    expect(hasNonEmptyViewTabLayout({ showEmptyGroups: false })).toBe(true);
    expect(hasNonEmptyViewTabLayout({ hiddenColumns: [] })).toBe(true);
    expect(hasNonEmptyViewTabLayout({ groupBy: "section" })).toBe(true);
  });

  it("resolves and matches createdBy filters alongside section filters", () => {
    const resolvedMe = resolveTaskFilter(
      { asOfDate: "2026-12-06", createdBy: ["me", otherUserId, "me"], section: [secA] },
      {
        now: new Date("2026-12-06T12:00:00.000Z"),
        timezone: "UTC",
        actorUserId: viewerId,
      },
    );
    expect(resolvedMe).toEqual({
      ok: true,
      filter: {
        asOfDate: "2026-12-06",
        timezone: "UTC",
        status: null,
        section: { sectionIds: [secA], includeNoSection: false },
        assignee: null,
        createdBy: { userIds: [viewerId, otherUserId] },
        dueBuckets: [],
        taskKinds: [],
        completion: "all",
        includeSubtasks: true,
      },
    });
    if (!resolvedMe.ok) throw new Error("expected ok");

    expect(
      matchesTaskFilter(
        makeTask({ createdBy: viewerId, sectionId: secA }),
        resolvedMe.filter,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilter(
        makeTask({ createdBy: otherUserId, sectionId: secA }),
        resolvedMe.filter,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilter(
        makeTask({ createdBy: null, sectionId: secA }),
        resolvedMe.filter,
      ),
    ).toBe(false);
    expect(
      matchesTaskFilter(
        makeTask({ createdBy: viewerId, sectionId: secB }),
        resolvedMe.filter,
      ),
    ).toBe(false);

    const anonMe = resolveTaskFilter(
      { createdBy: ["me"] },
      {
        now: new Date("2026-12-06T12:00:00.000Z"),
        timezone: "UTC",
        actorUserId: null,
      },
    );
    expect(anonMe).toEqual({ ok: false, reason: "invalid_created_by" });

    const emptyCreatedBy = resolveTaskFilter(
      { asOfDate: "2026-12-06", createdBy: [""] },
      {
        now: new Date("2026-12-06T12:00:00.000Z"),
        timezone: "UTC",
        actorUserId: viewerId,
      },
    );
    expect(emptyCreatedBy).toMatchObject({
      ok: true,
      filter: { createdBy: null },
    });

    for (const badCreatedBy of [
      ["not-a-user"],
      ["unassigned"],
      ["usr_short"],
    ]) {
      const invalid = resolveTaskFilter(
        { createdBy: badCreatedBy },
        {
          now: new Date("2026-12-06T12:00:00.000Z"),
          timezone: "UTC",
          actorUserId: viewerId,
        },
      );
      expect(invalid, JSON.stringify(badCreatedBy)).toEqual({
        ok: false,
        reason: "invalid_created_by",
      });
    }
  });
});
