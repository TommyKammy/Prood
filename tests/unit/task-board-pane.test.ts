import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectDto, RealtimeChangeEventDto, TaskDto } from "@prood/contracts";
import {
  isValidIsoDate,
  isValidIsoTimestamp,
  type StatusId,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import {
  applyTaskPaneConflictState,
  applyTaskPaneRealtimeState,
  computeBoardDropNeighbors,
  computeBoardReorder,
  groupBoardColumns,
  initialTaskPaneState,
  isEditableTarget,
  isImeComposing,
} from "@prood/web";

function task(
  id: string,
  sortOrder: string,
  overrides: Partial<TaskDto> = {},
): TaskDto {
  return {
    id: id as TaskPublicId,
    version: 1,
    workspaceId: "wks_00000000000000000000000000" as WorkspaceId,
    projectId: null,
    effectiveProjectId: "prj_00000000000000000000000000" as never,
    parentTaskId: null,
    statusId: "sts_00000000000000000000000000" as StatusId,
    issueKey: null,
    branchName: null,
    title: id,
    description: "",
    assigneeId: null,
    createdBy: null,
    dueOn: null,
    completedAt: null,
    position: 0,
    sortOrder,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    ...overrides,
  };
}

function project(): ProjectDto {
  return {
    id: "prj_00000000000000000000000000" as never,
    workspaceId: "wks_00000000000000000000000000" as WorkspaceId,
    kind: "general",
    visibility: "workspace",
    name: "Demo",
    description: "",
    statuses: [
      {
        id: "sts_00000000000000000000000000" as StatusId,
        projectId: "prj_00000000000000000000000000" as never,
        name: "To Do",
        category: "todo",
        position: 0,
      },
      {
        id: "sts_00000000000000000000000001" as StatusId,
        projectId: "prj_00000000000000000000000000" as never,
        name: "Done",
        category: "done",
        position: 1,
      },
    ],
    devSettings: null,
    myRole: "member",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

describe("isValidIsoTimestamp", () => {
  it("accepts real calendar timestamps with an explicit time zone", () => {
    expect(isValidIsoTimestamp("2026-11-30T12:00:00Z")).toBe(true);
    expect(isValidIsoTimestamp("2026-11-30T12:00:00.123Z")).toBe(true);
    expect(isValidIsoTimestamp("2026-11-30T12:00:00.123456789+09:00")).toBe(true);
    expect(isValidIsoTimestamp("2028-02-29T23:59:59-05:30")).toBe(true);
  });

  it("rejects invalid dates, missing time zones, and out-of-range components", () => {
    for (const value of [
      "not-a-date",
      "2026-02-30T12:00:00Z",
      "2026-11-30T12:00:00",
      "2026-11-30T24:00:00Z",
      "2026-11-30T12:60:00Z",
      "2026-11-30T12:00:60Z",
      "2026-11-30T12:00:00+24:00",
      "2026-11-30T12:00:00+09:60",
      "2026-11-30 12:00:00Z",
      "2026-11-30T12:00:00z",
    ]) {
      expect(isValidIsoTimestamp(value), value).toBe(false);
    }
    expect(isValidIsoDate("2026-02-30")).toBe(false);
  });
});

describe("Board ordering", () => {
  const first = task("tsk_00000000000000000000000001", "A");
  const second = task("tsk_00000000000000000000000002", "B");
  const third = task("tsk_00000000000000000000000003", "C");
  const column = [first, second, third];

  it("computes up/down neighbors within a column", () => {
    expect(computeBoardReorder(column, second.id, "up")).toEqual({
      beforeTaskId: null,
      afterTaskId: first.id,
    });
    expect(computeBoardReorder(column, second.id, "down")).toEqual({
      beforeTaskId: third.id,
      afterTaskId: null,
    });
    expect(computeBoardReorder(column, third.id, "down")).toBeNull();
    expect(computeBoardReorder(column, first.id, "up")).toBeNull();
  });

  it("computes drop neighbors after removing the dragged task", () => {
    expect(
      computeBoardDropNeighbors(column, first.id, third.id, "after"),
    ).toEqual({ beforeTaskId: third.id, afterTaskId: null });
    expect(
      computeBoardDropNeighbors(column, third.id, first.id, "before"),
    ).toEqual({ beforeTaskId: null, afterTaskId: first.id });
    expect(computeBoardDropNeighbors(column, second.id, null, "end")).toEqual({
      beforeTaskId: third.id,
      afterTaskId: null,
    });
  });

  it("groups statuses in position order and appends a no-status column", () => {
    const orphan = task("tsk_00000000000000000000000009", "D", { statusId: null });
    const columns = groupBoardColumns(project(), [...column, orphan]);
    expect(columns.map((column) => column.statusId)).toEqual([
      "sts_00000000000000000000000000",
      "sts_00000000000000000000000001",
      null,
    ]);
    expect(columns[2]!.tasks.map((item) => item.id)).toEqual([orphan.id]);
  });
});

describe("TaskPane draft protection and conflict state", () => {
  const baseTask = task("tsk_00000000000000000000000001", "A", { version: 3 });

  function event(
    eventType: RealtimeChangeEventDto["eventType"],
    taskValue?: TaskDto,
  ): RealtimeChangeEventDto {
    return {
      contractVersion: 1,
      type: "change",
      eventId: "evt_00000000000000000000000000" as never,
      eventType,
      workspaceId: "wks_00000000000000000000000000" as WorkspaceId,
      projectId: null,
      taskId: baseTask.id,
      ...(taskValue ? { task: taskValue } : {}),
      occurredAt: "2026-11-30T00:00:00.000Z",
      cursor: "1",
    };
  }

  it("syncs a clean pane to the latest task and version", () => {
    const state = initialTaskPaneState(baseTask);
    const incoming = { ...baseTask, version: 4, title: "Remote" };
    const next = applyTaskPaneRealtimeState(
      state,
      event("task.updated", incoming),
      baseTask.id,
    );
    expect(next.task.title).toBe("Remote");
    expect(next.baseVersion).toBe(4);
    expect(next.remoteUpdate).toBe(false);
  });

  it("never overwrites a dirty draft or its baseVersion", () => {
    const dirty = { ...initialTaskPaneState(baseTask), isDirty: true };
    const incoming = { ...baseTask, version: 9, title: "Remote" };
    const next = applyTaskPaneRealtimeState(
      dirty,
      event("task.started", incoming),
      baseTask.id,
    );
    expect(next.task.title).toBe(baseTask.title);
    expect(next.baseVersion).toBe(3);
    expect(next.remoteUpdate).toBe(true);
    expect(next.isDirty).toBe(true);
  });

  it("keeps the draft while exposing the server conflict version", () => {
    const dirty = { ...initialTaskPaneState(baseTask), isDirty: true };
    const next = applyTaskPaneConflictState(dirty, 7);
    expect(next.baseVersion).toBe(3);
    expect(next.conflictCurrentVersion).toBe(7);
    expect(next.task).toBe(baseTask);
  });

  it("marks deleted tasks without discarding unsaved input", () => {
    const dirty = { ...initialTaskPaneState(baseTask), isDirty: true };
    const next = applyTaskPaneRealtimeState(
      dirty,
      event("task.deleted"),
      baseTask.id,
    );
    expect(next.deleted).toBe(true);
    expect(next.baseVersion).toBe(3);
    expect(next.isDirty).toBe(true);
  });

  it("ignores events for other tasks", () => {
    const state = initialTaskPaneState(baseTask);
    const other = task("tsk_00000000000000000000000002", "B");
    const next = applyTaskPaneRealtimeState(
      state,
      { ...event("task.updated", other), taskId: other.id },
      baseTask.id,
    );
    expect(next).toBe(state);
  });
});

describe("IME-guarded keyboard helpers", () => {
  it("detects composing events and editable targets", () => {
    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 66 })).toBe(false);
    expect(isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(
      true,
    );
    expect(
      isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget),
    ).toBe(true);
    expect(isEditableTarget({ tagName: "DIV" } as unknown as EventTarget)).toBe(
      false,
    );
  });
});

describe("web shell lazy chunk budget", () => {
  it("keeps the Board, TaskPane and task API out of the eager shell graph", () => {
    const metafile = JSON.parse(
      readFileSync(resolve(process.cwd(), "apps/web/dist/metafile.json"), "utf8"),
    ) as {
      outputs: Record<
        string,
        { entryPoint?: string; imports?: Array<{ kind: string; path?: string }> }
      >;
    };
    const outputs = metafile.outputs;
    const shellKey = Object.keys(outputs).find((key) =>
      outputs[key]?.entryPoint?.endsWith("src/shell-entry.ts"),
    );
    expect(shellKey).toBeTruthy();
    const eager = new Set<string>([shellKey!]);
    const queue = [shellKey!];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const imported of outputs[current]?.imports ?? []) {
        if (
          imported.kind !== "dynamic-import" &&
          imported.path &&
          !eager.has(imported.path)
        ) {
          eager.add(imported.path);
          queue.push(imported.path);
        }
      }
    }
    const eagerInputs = new Set<string>();
    for (const key of eager) {
      for (const input of Object.keys(
        (outputs[key] as { inputs?: Record<string, unknown> }).inputs ?? {},
      )) {
        eagerInputs.add(input.replace(/\\/g, "/"));
      }
    }
    for (const name of ["task-board.ts", "task-pane.ts", "task-api.ts"]) {
      expect(
        Array.from(eagerInputs).some((input) => input.endsWith(`/${name}`)),
        `${name} must stay lazy`,
      ).toBe(false);
    }
    const allInputs = Object.values(outputs).flatMap((output) =>
      Object.keys((output as { inputs?: Record<string, unknown> }).inputs ?? {}),
    );
    for (const name of ["task-board.ts", "task-pane.ts", "task-api.ts"]) {
      expect(
        allInputs.some((input) => input.replace(/\\/g, "/").endsWith(`/${name}`)),
        `${name} must be bundled in a chunk`,
      ).toBe(true);
    }
  });
});
