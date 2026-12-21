import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectDto, TaskDto } from "@prood/contracts";
import {
  deriveAutomationRuleSlug,
  isoDateToDayNumber,
  MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { parseRule } from "@prood/application";
import {
  createScheduleView,
  packCalendarWeekSpans,
} from "../../packages/features/timeline/browser/index.js";

const WS = "wks_01J00000000000000000000001" as WorkspaceId;
const PRJ = "prj_01J00000000000000000000001" as ProjectId;
const STS_TODO = "sts_01J00000000000000000000001" as StatusId;
const TSK_MULTI = "tsk_01J00000000000000000000001" as TaskPublicId;
const TSK_SINGLE = "tsk_01J00000000000000000000002" as TaskPublicId;
const USR = "usr_01J00000000000000000000001" as UserId;

function makeProject(): ProjectDto {
  return {
    id: PRJ,
    workspaceId: WS,
    name: "Calendar Polish",
    description: "",
    kind: "standard",
    visibility: "workspace",
    myRole: "admin",
    color: "blue",
    icon: null,
    projectStatus: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    devSettings: null,
    statuses: [
      { id: STS_TODO, name: "To Do", category: "todo", position: 0 },
    ],
  } as unknown as ProjectDto;
}

function makeTask(partial: Partial<TaskDto> & Pick<TaskDto, "id" | "title">): TaskDto {
  return {
    workspaceId: WS,
    projectId: PRJ,
    effectiveProjectId: PRJ,
    sectionId: null,
    parentTaskId: null,
    issueKey: null,
    description: "",
    statusId: STS_TODO,
    assigneeId: null,
    assigneeDisplayName: null,
    createdBy: USR,
    taskKind: "task",
    progress: 0,
    estimateHours: null,
    actualMinutes: 0,
    startOn: null,
    dueOn: null,
    completedAt: null,
    sortOrder: "a0",
    version: 1,
    approvalStatus: null,
    customFields: {},
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    deletedAt: null,
    ...partial,
  } as unknown as TaskDto;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function installDom() {
  const win = new Window({ url: "http://localhost/" });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevNode = globalThis.Node;
  globalThis.document = win.document as unknown as Document;
  globalThis.window = win as unknown as typeof globalThis.window;
  globalThis.HTMLElement = win.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Node = win.Node as unknown as typeof Node;
  cleanups.push(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.Node = prevNode;
    void win.happyDOM.close();
  });
}

describe("Phase 26.5 Batch 3: automation slugs & displayName (UX-190e)", () => {
  it("preserves valid ASCII slugs verbatim and hashes Japanese names deterministically", () => {
    expect(deriveAutomationRuleSlug("start-review_1")).toBe("start-review_1");
    expect(deriveAutomationRuleSlug("  auto_sync  ")).toBe("auto_sync");

    const jaSlug1 = deriveAutomationRuleSlug("完了時にレビュー依頼");
    const jaSlug2 = deriveAutomationRuleSlug("完了時にレビュー依頼");
    const jaSlugOther = deriveAutomationRuleSlug("期限超過で通知");
    expect(jaSlug1).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    expect(jaSlug1).toBe(jaSlug2);
    expect(jaSlug1).not.toBe(jaSlugOther);

    const mixed = deriveAutomationRuleSlug("Review 依頼");
    expect(mixed).toMatch(/^review-[a-z0-9]+$/);

    const collided = deriveAutomationRuleSlug("完了時にレビュー依頼", new Set([jaSlug1]));
    expect(collided).not.toBe(jaSlug1);
    expect(collided).toMatch(/^[A-Za-z0-9_-]{1,80}$/);

    // ASCII slugs also deduplicate against existingSlugs.
    expect(deriveAutomationRuleSlug("my-rule", new Set(["my-rule"]))).toBe("my-rule-2");
    expect(
      deriveAutomationRuleSlug("my-rule", new Set(["my-rule", "my-rule-2"])),
    ).toBe("my-rule-3");
    // Hash suffix keeps full 7 base-36 chars and never yields "--".
    const dashed = deriveAutomationRuleSlug("a".repeat(47) + "- 依頼");
    expect(dashed).not.toContain("--");
    expect(dashed).toMatch(/^[a-z0-9-]+-[a-z0-9]{7}$/);
  });

  it("validates optional displayName in parseRule", () => {
    const base = {
      when: "task.created",
      action: { field: "statusId", value: STS_TODO },
    };
    const withJa = parseRule({ ...base, displayName: "  完了時にレビュー依頼  " });
    expect(withJa?.displayName).toBe("完了時にレビュー依頼");

    const without = parseRule(base);
    expect(without).not.toBeNull();
    expect("displayName" in without!).toBe(false);

    const explicitUndef = parseRule({ ...base, displayName: undefined });
    expect(explicitUndef).not.toBeNull();
    expect("displayName" in explicitUndef!).toBe(false);

    expect(parseRule({ ...base, displayName: "line1\nline2" })).toBeNull();
    expect(parseRule({ ...base, displayName: "bad\u0000name" })).toBeNull();

    expect(parseRule({ ...base, displayName: "   " })).toBeNull();
    expect(
      parseRule({ ...base, displayName: "あ".repeat(MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH + 1) }),
    ).toBeNull();
  });
});

describe("Phase 26.5 Batch 3: calendar week-spanning bars & filter tools (UX-190g)", () => {
  it("splits a 5-day task across week boundaries and packs overlapping spans into lanes", () => {
    const week1Start = isoDateToDayNumber("2026-12-06"); // Sunday
    const week2Start = isoDateToDayNumber("2026-12-13"); // Next Sunday
    const items = [
      {
        id: "cross",
        item: "cross",
        startDay: isoDateToDayNumber("2026-12-10"), // Thu
        endDay: isoDateToDayNumber("2026-12-14"), // Mon (5 days)
      },
      {
        id: "overlap",
        item: "overlap",
        startDay: isoDateToDayNumber("2026-12-11"), // Fri
        endDay: isoDateToDayNumber("2026-12-12"), // Sat (2 days)
      },
      {
        id: "single",
        item: "single",
        startDay: isoDateToDayNumber("2026-12-10"),
        endDay: isoDateToDayNumber("2026-12-10"),
      },
    ];

    const lanes1 = packCalendarWeekSpans(items, week1Start);
    expect(lanes1).toHaveLength(2);
    expect(lanes1[0]![0]).toMatchObject({
      id: "cross",
      colStart: 5,
      colSpan: 3,
      continuesLeft: false,
      continuesRight: true,
    });
    expect(lanes1[1]![0]).toMatchObject({
      id: "overlap",
      colStart: 6,
      colSpan: 2,
      continuesLeft: false,
      continuesRight: false,
    });

    const lanes2 = packCalendarWeekSpans(items, week2Start);
    expect(lanes2).toHaveLength(1);
    expect(lanes2[0]![0]).toMatchObject({
      id: "cross",
      colStart: 1,
      colSpan: 2,
      continuesLeft: true,
      continuesRight: false,
    });
  });

  it("renders multi-day tasks as CSP-safe span bars and keeps single-day chips in day cells", () => {
    installDom();
    const today = new Date().toISOString().slice(0, 10);
    const monthPrefix = today.slice(0, 7);
    const multiStart = `${monthPrefix}-10`;
    const multiEnd = `${monthPrefix}-12`;
    const singleDay = `${monthPrefix}-15`;

    let toolsMounted = false;
    const cal = createScheduleView({
      mode: "calendar",
      project: makeProject(),
      tasks: [
        makeTask({ id: TSK_MULTI, title: "Multi-day", startOn: multiStart, dueOn: multiEnd }),
        makeTask({ id: TSK_SINGLE, title: "Single-day", startOn: singleDay, dueOn: singleDay }),
      ],
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
      renderCalendarTools: (host) => {
        toolsMounted = true;
        const btn = document.createElement("button");
        btn.setAttribute("data-calendar-tool", "filter");
        host.append(btn);
      },
    });
    cleanups.push(() => cal.destroy());

    expect(toolsMounted).toBe(true);
    expect(cal.element.querySelector('[data-calendar-tool="filter"]')).not.toBeNull();
    const spanBars = cal.element.querySelectorAll<HTMLElement>(
      `.prood-calendar-span-bar[data-calendar-task="${TSK_MULTI}"]`,
    );
    expect(spanBars.length).toBeGreaterThanOrEqual(1);
    expect(spanBars.length).toBeLessThanOrEqual(2);
    for (const bar of spanBars) {
      expect(bar.getAttribute("style")).toBeNull();
    }
    expect(
      cal.element.querySelector(
        `[data-calendar-day="${singleDay}"] [data-calendar-task="${TSK_SINGLE}"]`,
      ),
    ).not.toBeNull();
    expect(cal.element.querySelectorAll("[style]").length).toBe(0);
  });
});

describe("Phase 26.5 Batch 3: Japanese filter glossary (UX-190h)", () => {
  it("uses フィルター consistently with zero フィルタ (missing macron) in ja catalogs", () => {
    const files = [
      "apps/web/src/i18n/shell-ja.ts",
      "apps/web/src/i18n/views-ja.ts",
    ];
    for (const rel of files) {
      const text = readFileSync(rel, "utf8");
      const matches = text.match(/フィルタ(?!ー)/g) ?? [];
      expect(matches, `${rel} contains フィルタ without ー`).toEqual([]);
    }
  });
});
