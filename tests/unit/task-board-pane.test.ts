import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  type ProjectDto,
  type RealtimeChangeEventDto,
  type TaskDto,
} from "@prood/contracts";
import {
  isValidIsoDate,
  isValidIsoTimestamp,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import {
  applyTaskPaneConflictState,
  applyTaskPaneRealtimeState,
  computeBoardDropNeighbors,
  computeBoardReorder,
  createI18n,
  groupBoardColumns,
  initialTaskPaneState,
  isDialogEvent,
  isEditableEvent,
  isEditableTarget,
  isImeComposing,
  renderBoardView,
  renderTaskListView,
  TaskPaneController,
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
    sectionId: null,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    issueKey: null,
    branchName: null,
    title: id,
    description: "",
    assigneeId: null,
    createdBy: null,
    startOn: null,
    dueOn: null,
    completedAt: null,
    position: 0,
    sortOrder,
    taskKind: "task",
    progress: 0,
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
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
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

  it("ignores a saved snapshot echoed over SSE but keeps same-version changes", () => {
    const state = initialTaskPaneState(baseTask);
    const echo = event("task.updated", { ...baseTask });
    expect(applyTaskPaneRealtimeState(state, echo, baseTask.id)).toBe(state);
    const renamed = { ...baseTask, assigneeDisplayName: "New name" };
    expect(applyTaskPaneRealtimeState(state, event("task.updated", renamed), baseTask.id).task).toBe(renamed);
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
    expect(
      isEditableTarget({
        tagName: "DIV",
        getAttribute: (name: string) => (name === "contenteditable" ? "plaintext-only" : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableTarget({
        tagName: "DIV",
        getAttribute: (name: string) => (name === "contenteditable" ? "false" : null),
      } as unknown as EventTarget),
    ).toBe(false);
    expect(
      isEditableTarget({ tagName: "NOBITA-EDITOR" } as unknown as EventTarget),
    ).toBe(true);
    expect(isEditableTarget({ tagName: "DIV" } as unknown as EventTarget)).toBe(
      false,
    );

    // Shadow DOM retargeted event: target is a non-editable host, but composedPath includes
    // the inner Shadow DOM contenteditable node.
    const shadowInner = { tagName: "DIV", isContentEditable: true } as unknown as EventTarget;
    const retargetedHost = { tagName: "CUSTOM-HOST" } as unknown as EventTarget;
    expect(
      isEditableEvent({
        target: retargetedHost,
        composedPath: () => [shadowInner, retargetedHost],
      }),
    ).toBe(true);
    expect(
      isEditableEvent({
        target: { tagName: "NOBITA-EDITOR" } as unknown as EventTarget,
      }),
    ).toBe(true);
    expect(
      isEditableEvent({
        target: { tagName: "BUTTON" } as unknown as EventTarget,
        composedPath: () => [{ tagName: "BUTTON" } as unknown as EventTarget],
      }),
    ).toBe(false);

    // Shadow DOM dialog/menu detection for Escape handling
    const shadowMenu = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "menu" : null),
    } as unknown as EventTarget;
    expect(
      isDialogEvent({
        target: retargetedHost,
        composedPath: () => [shadowMenu, retargetedHost],
      }),
    ).toBe(true);
    expect(
      isDialogEvent({
        target: { tagName: "BUTTON" } as unknown as EventTarget,
        composedPath: () => [{ tagName: "BUTTON" } as unknown as EventTarget],
      }),
    ).toBe(false);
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
    expect(
      Array.from(eagerInputs).filter((input) => input.includes("/task-board/")),
      "Board internals must stay lazy",
    ).toEqual([]);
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

describe("Board, List and TaskPane review regression guards", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function installDom() {
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", win.document);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    return win;
  }

  function jsonRes(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  const prjAId = "prj_00000000000000000000000001" as ProjectId;
  const prjBId = "prj_00000000000000000000000002" as ProjectId;
  const stsATodo = "sts_00000000000000000000000001" as StatusId;
  const stsADone = "sts_00000000000000000000000002" as StatusId;
  const stsBDoing = "sts_00000000000000000000000003" as StatusId;

  function makeProject(
    id: ProjectId,
    name: string,
    statuses: ProjectDto["statuses"],
  ): ProjectDto {
    return {
      id,
      workspaceId: "wks_00000000000000000000000000" as WorkspaceId,
      name,
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      archivedAt: null,
      deletedAt: null,
      version: 1,
      kind: "general",
      visibility: "workspace",
      createdAt: "2026-11-30T00:00:00.000Z",
      updatedAt: "2026-11-30T00:00:00.000Z",
      myRole: "admin",
      devSettings: null,
      statuses,
    };
  }

  it("skips POST /reorder when dropping a card into an empty Board column", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
      { id: stsADone, projectId: prjAId, name: "Done", category: "done", position: 1 },
    ]);
    const t1 = task("tsk_00000000000000000000000010", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      version: 1,
    });
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
        if (init?.method === "PATCH" && url.pathname === `/api/v1/tasks/${t1.id}`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task: { ...t1, statusId: stsADone, version: 2 },
          });
        }
        throw new Error(`Unexpected request: ${init?.method} ${url.pathname}`);
      }),
    );

    const onRefresh = vi.fn();
    const board = renderBoardView({
      project: projectA,
      tasks: [t1],
      i18n: createI18n(),
      selectedTaskId: null,
      onSelectTask: vi.fn(),
      onRefresh,
    });
    (win.document as unknown as Document).body.appendChild(board);

    const card = board.querySelector(`[data-board-card="${t1.id}"]`)!;
    const emptyCol = board.querySelector(`[data-board-column="${stsADone}"]`)!;
    card.dispatchEvent(new win.Event("dragstart", { bubbles: true }) as unknown as Event);
    emptyCol.dispatchEvent(new win.Event("drop", { bubbles: true, cancelable: true }) as unknown as Event);

    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(calls).toEqual([`PATCH /api/v1/tasks/${t1.id}`]);
    expect(board.querySelector("[data-board-error]")?.hasAttribute("hidden")).toBe(true);
  });

  it("does not open TaskPane when Enter/Space is pressed on a List row's Copy button", async () => {
    const win = installDom();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ contractVersion: CONTRACT_VERSION, members: [] })),
    );
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const t1 = task("tsk_00000000000000000000000011", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
    });
    const onSelectTask = vi.fn();
    const list = renderTaskListView({
      project: projectA,
      tasks: [t1],
      i18n: createI18n(),
      draftTitle: "",
      draftStatusId: stsATodo,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: vi.fn(),
      onSubmitCreate: vi.fn(),
      onSelectTask,
    });
    (win.document as unknown as Document).body.appendChild(list);

    const copyBtn = list.querySelector(`[data-task-row="${t1.id}"] button`)!;
    expect(copyBtn).not.toBeNull();
    const btnEvent = new win.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    copyBtn.dispatchEvent(btnEvent as unknown as Event);
    expect(onSelectTask).not.toHaveBeenCalled();
    expect(btnEvent.defaultPrevented).toBe(false);

    const row = list.querySelector(`[data-task-row="${t1.id}"]`)!;
    const rowEvent = new win.KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    row.dispatchEvent(rowEvent as unknown as Event);
    expect(onSelectTask).toHaveBeenCalledWith(t1.id);
    list.remove();
    await Promise.resolve();
  });

  it("preserves edits made during an in-flight save, resets delete confirmation on rerender, and rebinds project on remote move", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const projectB = makeProject(prjBId, "B", [
      { id: stsBDoing, projectId: prjBId, name: "Doing B", category: "in_progress", position: 0 },
    ]);
    const t1 = task("tsk_00000000000000000000000012", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Initial",
      version: 1,
    });

    let resolvePatch!: (res: Response) => void;
    let patchCount = 0;
    const patchBodies: Array<Record<string, unknown>> = [];
    const deleteCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${t1.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: t1 });
        }
        if (method === "GET" && url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${t1.id}`) {
          patchCount += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          patchBodies.push(body);
          if (patchCount === 1) {
            return new Promise<Response>((resolveResponse) => {
              resolvePatch = resolveResponse;
            });
          }
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task: {
              ...t1,
              effectiveProjectId: prjBId,
              projectId: prjBId,
              title: String(body.title ?? t1.title),
              statusId: body.statusId === undefined ? stsBDoing : body.statusId,
              version: Number(body.expectedVersion) + 1,
            },
          });
        }
        if (method === "DELETE" && url.pathname === `/api/v1/tasks/${t1.id}`) {
          deleteCalls.push(url.pathname);
          return jsonRes({ contractVersion: CONTRACT_VERSION, deletedTaskId: t1.id });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: t1.id,
      project: projectA,
      projects: [projectA, projectB],
      getProjects: () => [projectA, projectB],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);

    await vi.waitFor(() =>
      expect(pane.element.querySelector("[data-task-pane-title]")).not.toBeNull(),
    );

    // 1. Arm delete once, then trigger a clean SSE remote move to project B:
    //    - deleteArmed must reset (1 click after rerender must NOT fire DELETE)
    //    - status dropdown must rebind to project B's statuses and select stsBDoing
    const deleteBtnBefore = pane.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-delete]",
    )!;
    deleteBtnBefore.click();
    expect(deleteBtnBefore.hasAttribute("data-task-pane-delete-confirm")).toBe(true);

    const movedTask: TaskDto = {
      ...t1,
      projectId: prjBId,
      effectiveProjectId: prjBId,
      statusId: stsBDoing,
      version: 2,
    };
    pane.handleRealtimeEvent({
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: "evt_move",
      eventType: "task.moved",
      workspaceId: t1.workspaceId,
      projectId: prjBId,
      fromProjectId: prjAId,
      taskId: t1.id,
      task: movedTask,
      occurredAt: "2026-11-30T00:01:00.000Z",
      cursor: "2",
    });

    const statusSelectAfterMove = pane.element.querySelector<HTMLSelectElement>(
      "[data-task-pane-status]",
    )!;
    expect(statusSelectAfterMove.value).toBe(stsBDoing);

    const deleteBtnAfter = pane.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-delete]",
    )!;
    expect(deleteBtnAfter.hasAttribute("data-task-pane-delete-confirm")).toBe(false);
    deleteBtnAfter.click();
    expect(deleteCalls).toHaveLength(0);
    expect(deleteBtnAfter.hasAttribute("data-task-pane-delete-confirm")).toBe(true);

    // 2. Edit title, click Save, and type more while the PATCH is still pending:
    //    - Title-only PATCHes must preserve stsBDoing by omitting statusId
    //    - Post-submit edits must NOT be clobbered when PATCH resolves
    const titleInput = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-title]",
    )!;
    titleInput.value = "First edit";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    pane.element.querySelector<HTMLButtonElement>("[data-task-pane-save]")!.click();

    await vi.waitFor(() => expect(patchCount).toBe(1));
    expect(patchBodies[0]).not.toHaveProperty("statusId");
    expect(patchBodies[0]?.expectedVersion).toBe(2);

    titleInput.value = "Second edit while saving";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    resolvePatch(
      jsonRes({
        contractVersion: CONTRACT_VERSION,
        task: { ...movedTask, title: "First edit", version: 3 },
      }),
    );

    await vi.waitFor(() =>
      expect(
        pane.element.querySelector("[data-task-pane-version]")?.textContent,
      ).toContain("3"),
    );
    expect(
      pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
    ).toBe("Second edit while saving");

    // Subsequent save submits the preserved draft against the new version 3
    pane.element.querySelector<HTMLButtonElement>("[data-task-pane-save]")!.click();
    await vi.waitFor(() => expect(patchCount).toBe(2));
    expect(patchBodies[1]?.title).toBe("Second edit while saving");
    expect(patchBodies[1]?.expectedVersion).toBe(3);
    expect(patchBodies[1]).not.toHaveProperty("statusId");

    pane.destroy();
  });

  it("refreshes same-project status metadata, reconciles subtasks on child SSE without losing parent draft, and saves draft before moving", async () => {
    const win = installDom();
    const stsANew = "sts_00000000000000000000000009" as StatusId;
    let currentProjects: ProjectDto[] = [
      makeProject(prjAId, "A", [
        { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
      ]),
      makeProject(prjBId, "B", [
        { id: stsBDoing, projectId: prjBId, name: "Doing B", category: "in_progress", position: 0 },
      ]),
    ];
    const parentTask = task("tsk_00000000000000000000000020", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Parent",
      version: 1,
    });
    const childTask = task("tsk_00000000000000000000000021", "b", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      parentTaskId: parentTask.id,
      statusId: stsATodo,
      title: "Remote Child",
      version: 1,
    });

    let serverSubtasks: TaskDto[] = [];
    const callOrder: string[] = [];
    const moveVersions: number[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${parentTask.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: parentTask });
        }
        if (method === "GET" && url.pathname.endsWith("/tasks")) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            tasks: [parentTask, ...serverSubtasks],
          });
        }
        if (method === "GET" && url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${parentTask.id}`) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          expect(body).not.toHaveProperty("statusId");
          callOrder.push(`PATCH:${String(body.title)}`);
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task: {
              ...parentTask,
              title: String(body.title ?? parentTask.title),
              statusId: stsANew,
              version: Number(body.expectedVersion) + 1,
            },
          });
        }
        if (method === "POST" && url.pathname === `/api/v1/tasks/${parentTask.id}/move`) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          callOrder.push(`MOVE:${String(body.projectId)}`);
          moveVersions.push(Number(body.expectedVersion));
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task: {
              ...parentTask,
              projectId: prjBId,
              effectiveProjectId: prjBId,
              statusId: stsBDoing,
              title: "Unsaved Before Move",
              version: Number(body.expectedVersion) + 1,
            },
          });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: parentTask.id,
      project: currentProjects[0]!,
      projects: currentProjects,
      getProjects: () => currentProjects,
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-title]")).not.toBeNull(),
      );

      // 1. Same-project status added remotely and assigned to the open task
      currentProjects = [
        makeProject(prjAId, "A", [
          { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
          { id: stsANew, projectId: prjAId, name: "QA", category: "in_progress", position: 1 },
        ]),
        currentProjects[1]!,
      ];
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_new_status",
        eventType: "task.updated",
        workspaceId: parentTask.workspaceId,
        projectId: prjAId,
        taskId: parentTask.id,
        task: { ...parentTask, statusId: stsANew, version: 2 },
        occurredAt: "2026-11-30T00:02:00.000Z",
        cursor: "3",
      });
      expect(
        pane.element.querySelector<HTMLSelectElement>("[data-task-pane-status]")?.value,
      ).toBe(stsANew);

      // 2. Edit parent title (dirty draft), then receive remote child created/deleted SSE:
      //    subtasks list must reconcile while preserving parent title draft.
      const titleInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-title]",
      )!;
      titleInput.value = "Unsaved Before Move";
      titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

      serverSubtasks = [childTask];
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_child_create",
        eventType: "task.created",
        workspaceId: parentTask.workspaceId,
        projectId: prjAId,
        taskId: childTask.id,
        task: childTask,
        occurredAt: "2026-11-30T00:03:00.000Z",
        cursor: "4",
      });
      await vi.waitFor(() =>
        expect(
          pane.element.querySelector(`[data-task-pane-subtask="${childTask.id}"]`),
        ).not.toBeNull(),
      );
      expect(titleInput.value).toBe("Unsaved Before Move");

      serverSubtasks = [];
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_child_del",
        eventType: "task.deleted",
        workspaceId: parentTask.workspaceId,
        projectId: prjAId,
        taskId: childTask.id,
        occurredAt: "2026-11-30T00:04:00.000Z",
        cursor: "5",
      });
      await vi.waitFor(() =>
        expect(
          pane.element.querySelector(`[data-task-pane-subtask="${childTask.id}"]`),
        ).toBeNull(),
      );
      expect(titleInput.value).toBe("Unsaved Before Move");

      // 3. Submit project move while dirty: must PATCH the draft (preserving stsANew)
      //    first, then POST /move with the new version 3.
      const moveSelect = pane.element.querySelector<HTMLSelectElement>(
        "[data-task-pane-move-project]",
      )!;
      moveSelect.value = prjBId;
      const moveForm = pane.element.querySelector<HTMLFormElement>(
        "[data-task-pane-move-form]",
      )!;
      moveForm.dispatchEvent(
        new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
      );

      await vi.waitFor(() => expect(callOrder).toHaveLength(2));
      expect(callOrder).toEqual([
        "PATCH:Unsaved Before Move",
        `MOVE:${prjBId}`,
      ]);
      expect(moveVersions).toEqual([3]);
    } finally {
      pane.destroy();
    }
  });

  it("reconciles open pane on resync and marks an open subtask deleted when an ancestor is deleted", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const grandParent = task("tsk_00000000000000000000000030", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Grandparent",
      version: 1,
    });
    const parent = task("tsk_00000000000000000000000031", "b", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      parentTaskId: grandParent.id,
      statusId: stsATodo,
      title: "Parent",
      version: 1,
    });
    let serverChild = task("tsk_00000000000000000000000032", "c", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      parentTaskId: parent.id,
      statusId: stsATodo,
      title: "Child v1",
      version: 1,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${serverChild.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: serverChild });
        }
        if (url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [] });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: serverChild.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [grandParent, parent, serverChild],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-title]")).not.toBeNull(),
      );

      // Clean resync reconciles fresh fields & version
      serverChild = { ...serverChild, title: "Child v2", version: 2 };
      await pane.syncFromServer();
      expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
      ).toBe("Child v2");
      expect(
        pane.element.querySelector("[data-task-pane-version]")?.textContent,
      ).toContain("2");

      // Dirty resync preserves draft and raises remote-update banner
      const titleInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-title]",
      )!;
      titleInput.value = "Local Child Draft";
      titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      expect(pane.hasUnsavedChanges()).toBe(true);

      serverChild = { ...serverChild, title: "Child v3", version: 3 };
      await pane.syncFromServer();
      expect(titleInput.value).toBe("Local Child Draft");
      expect(
        pane.element.querySelector("[data-task-pane-remote-update]"),
      ).not.toBeNull();

      // Ancestor (grandparent) deletion cascades to the open descendant pane
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_gp_del",
        eventType: "task.deleted",
        workspaceId: serverChild.workspaceId,
        projectId: prjAId,
        taskId: grandParent.id,
        occurredAt: "2026-11-30T00:05:00.000Z",
        cursor: "6",
      });
      expect(pane.element.querySelector("[data-task-pane-deleted]")).not.toBeNull();
      expect(titleInput.disabled).toBe(true);
    } finally {
      pane.destroy();
    }
  });

  it("rejects stale syncFromServer/reconcile snapshots and reconciles open subtasks on ancestor task.moved SSE", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const projectB = makeProject(prjBId, "B", [
      { id: stsBDoing, projectId: prjBId, name: "Doing B", category: "in_progress", position: 0 },
    ]);
    const parent = task("tsk_00000000000000000000000040", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Parent",
      version: 1,
    });
    const childV1 = task("tsk_00000000000000000000000041", "b", {
      projectId: null,
      effectiveProjectId: prjAId,
      parentTaskId: parent.id,
      statusId: stsATodo,
      title: "Child v1",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });
    const childV2 = {
      ...childV1,
      title: "Child v2 (stale)",
      version: 2,
      updatedAt: "2026-11-30T00:02:00.000Z",
    };
    const childV3 = {
      ...childV1,
      title: "Child v3 (fresh)",
      version: 3,
      updatedAt: "2026-11-30T00:03:00.000Z",
    };
    const childMovedToB = {
      ...childV3,
      effectiveProjectId: prjBId,
      statusId: stsBDoing,
      version: 3,
      updatedAt: "2026-11-30T00:04:00.000Z",
    };

    let getCount = 0;
    let resolveStaleSync!: (res: Response) => void;
    const staleSyncDeferred = new Promise<Response>((resolve) => {
      resolveStaleSync = resolve;
    });
    let serverLatest = childV1;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${childV1.id}`) {
          getCount += 1;
          if (getCount === 1) {
            return jsonRes({ contractVersion: CONTRACT_VERSION, task: childV1 });
          }
          if (getCount === 2) {
            return staleSyncDeferred;
          }
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: serverLatest });
        }
        if (url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [] });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: childV1.id,
      project: projectA,
      projects: [projectA, projectB],
      getProjects: () => [projectA, projectB],
      getTasks: () => [parent, childV1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-title]")).not.toBeNull(),
      );

      // Start an in-flight syncFromServer() that will resolve with stale v2
      const staleSyncPromise = pane.syncFromServer();
      await vi.waitFor(() => expect(getCount).toBe(2));

      // Before staleSync resolves, SSE advances the pane to v3
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_child_v3",
        eventType: "task.updated",
        workspaceId: childV1.workspaceId,
        projectId: prjAId,
        taskId: childV1.id,
        task: childV3,
        occurredAt: "2026-11-30T00:03:00.000Z",
        cursor: "10",
      });
      expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
      ).toBe("Child v3 (fresh)");

      // Now stale v2 sync resolves — must NOT overwrite v3
      resolveStaleSync(jsonRes({ contractVersion: CONTRACT_VERSION, task: childV2 }));
      await staleSyncPromise;
      expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
      ).toBe("Child v3 (fresh)");
      expect(
        pane.element.querySelector("[data-task-pane-version]")?.textContent,
      ).toContain("3");

      // Direct stale reconcileTask(v2) must also be rejected
      pane.reconcileTask(childV2);
      expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
      ).toBe("Child v3 (fresh)");

      // Parent task.moved SSE triggers syncFromServer() and rebinds the inherited subtask pane to project B
      serverLatest = childMovedToB;
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_parent_moved",
        eventType: "task.moved",
        workspaceId: parent.workspaceId,
        projectId: prjBId,
        fromProjectId: prjAId,
        taskId: parent.id,
        task: { ...parent, projectId: prjBId, effectiveProjectId: prjBId, statusId: stsBDoing, version: 2 },
        occurredAt: "2026-11-30T00:04:00.000Z",
        cursor: "11",
      });
      await vi.waitFor(() =>
        expect(
          pane.element.querySelector<HTMLSelectElement>("[data-task-pane-status]")?.value,
        ).toBe(stsBDoing),
      );
      expect(getCount).toBe(3);
    } finally {
      pane.destroy();
    }
  });

  it("preserves a newer SSE update that arrives while a PATCH save is in flight (4747523940)", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const tV1 = task("tsk_00000000000000000000000050", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Initial v1",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });
    const tV2 = {
      ...tV1,
      title: "Saved v2",
      version: 2,
      updatedAt: "2026-11-30T00:02:00.000Z",
    };
    const tV3 = {
      ...tV1,
      title: "Remote v3",
      version: 3,
      updatedAt: "2026-11-30T00:03:00.000Z",
    };

    let resolvePatch!: (res: Response) => void;
    const patchDeferred = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });
    const savedSnapshots: TaskDto[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${tV1.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: tV1 });
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${tV1.id}`) {
          return patchDeferred;
        }
        if (url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [] });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: tV1.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [tV1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: (saved) => savedSnapshots.push(saved),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-title]")).not.toBeNull(),
      );

      // Edit title and submit save (PATCH will resolve to v2)
      const titleInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-title]",
      )!;
      titleInput.value = "Saved v2";
      titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      pane.element
        .querySelector<HTMLButtonElement>("[data-task-pane-save]")!
        .click();

      // While PATCH is in flight, SSE delivers v3 from another client
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_remote_v3",
        eventType: "task.updated",
        workspaceId: tV1.workspaceId,
        projectId: prjAId,
        taskId: tV1.id,
        task: tV3,
        occurredAt: "2026-11-30T00:03:00.000Z",
        cursor: "20",
      });
      expect(pane.element.querySelector("[data-task-pane-remote-update]")).not.toBeNull();

      // Now PATCH HTTP response (v2) returns — pane & shell must keep v3, NOT downgrade to v2
      resolvePatch(jsonRes({ contractVersion: CONTRACT_VERSION, task: tV2 }));
      await vi.waitFor(() => expect(savedSnapshots).toHaveLength(1));
      expect(savedSnapshots[0]?.version).toBe(3);
      expect(savedSnapshots[0]?.title).toBe("Remote v3");
      expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
      ).toBe("Remote v3");
      expect(
        pane.element.querySelector("[data-task-pane-version]")?.textContent,
      ).toContain("3");
    } finally {
      pane.destroy();
    }
  });

  it("refreshes the List filter bar member options after TTL expiry or membership refresh (4747523949)", async () => {
    const win = installDom();
    const freshPrjId = "prj_00000000000000000000000099" as ProjectId;
    const project = makeProject(freshPrjId, "Members Project", [
      { id: stsATodo, projectId: freshPrjId, name: "To Do", category: "todo", position: 0 },
    ]);
    let memberList = [
      {
        userId: "usr_00000000000000000000000001",
        email: "alice@example.com",
        displayName: "Alice",
        role: "admin",
        assignable: true,
      },
    ];
    let memberFetches = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/projects/${freshPrjId}/members`) {
          memberFetches += 1;
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: memberList });
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const mountList = () => {
      const el = renderTaskListView({
        project,
        tasks: [],
        i18n: createI18n(),
        draftTitle: "",
        draftStatusId: "",
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        onDraftChange: vi.fn(),
        onSubmitCreate: vi.fn(),
        onFiltersChange: vi.fn(),
      });
      (win.document as unknown as Document).body.replaceChildren(el);
      return el;
    };

    const first = mountList();
    first.querySelector<HTMLButtonElement>('[data-list-tool="filter"]')!.click();
    expect(first.querySelector("[data-task-filter]")).toBeNull();
    first.querySelector<HTMLButtonElement>("[data-filter-add]")!.click();
    first.querySelector<HTMLButtonElement>('[data-filter-choice="assignee"]')!.click();
    await vi.waitFor(() =>
      expect(
        first.querySelector('[data-task-filter="assignee"] option[value="usr_00000000000000000000000001"]'),
      ).not.toBeNull(),
    );
    expect(memberFetches).toBe(1);

    // Add a new project member and dispatch prood:admin-refresh (SSE membership invalidation)
    memberList = [
      ...memberList,
      {
        userId: "usr_00000000000000000000000002",
        email: "bob@example.com",
        displayName: "Bob",
        role: "member",
        assignable: true,
      },
    ];
    (win.document as unknown as Document).dispatchEvent(
      new win.Event("prood:admin-refresh") as unknown as Event,
    );

    const second = mountList();
    await vi.waitFor(() =>
      expect(
        second.querySelector('[data-task-filter="assignee"] option[value="usr_00000000000000000000000002"]'),
      ).not.toBeNull(),
    );
    expect(memberFetches).toBe(2);

    // Also verify TTL expiry (Date.now advances past 5s) refreshes newly added members
    memberList = [
      ...memberList,
      {
        userId: "usr_00000000000000000000000003",
        email: "carol@example.com",
        displayName: "Carol",
        role: "member",
        assignable: true,
      },
    ];
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    try {
      const third = mountList();
      await vi.waitFor(() =>
        expect(
          third.querySelector('[data-task-filter="assignee"] option[value="usr_00000000000000000000000003"]'),
        ).not.toBeNull(),
      );
      expect(memberFetches).toBe(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("refreshes subtasks on resync, preserves subtask-title draft across parent SSE, and omits unchanged assigneeId in PATCH (4747595332 / 4747595340 / 4747595349)", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const removedAssignee = "usr_00000000000000000000000088" as never;
    const parent = task("tsk_00000000000000000000000060", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      assigneeId: removedAssignee,
      assigneeDisplayName: "Former Member",
      title: "Parent v1",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });
    const missedChild = task("tsk_00000000000000000000000061", "b", {
      projectId: null,
      effectiveProjectId: prjAId,
      parentTaskId: parent.id,
      statusId: stsATodo,
      title: "Created During Disconnect",
      version: 1,
    });

    let serverTasks: TaskDto[] = [parent];
    const patchPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${parent.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: parent });
        }
        if (method === "GET" && url.pathname === `/api/v1/projects/${prjAId}/tasks`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: serverTasks });
        }
        if (method === "GET" && url.pathname.endsWith("/members")) {
          // Former member is no longer in workspace memberships
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${parent.id}`) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          patchPayloads.push(body);
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task: { ...parent, title: String(body.title ?? parent.title), version: 2 },
          });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: parent.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => serverTasks,
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-title]")).not.toBeNull(),
      );
      expect(pane.element.querySelector(`[data-task-pane-subtask="${missedChild.id}"]`)).toBeNull();

      // 1. Subtask created during SSE disconnect: parent version is unchanged,
      //    but syncFromServer() must still refresh cached subtasks (#4747595332).
      serverTasks = [parent, missedChild];
      await pane.syncFromServer();
      await vi.waitFor(() =>
        expect(
          pane.element.querySelector(`[data-task-pane-subtask="${missedChild.id}"]`),
        ).not.toBeNull(),
      );

      // 2. Typing into subtask title input survives a clean parent SSE rerender (#4747595340).
      const subtaskInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-subtask-title]",
      )!;
      subtaskInput.value = "Draft Subtask Name";
      subtaskInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_parent_v2",
        eventType: "task.updated",
        workspaceId: parent.workspaceId,
        projectId: prjAId,
        taskId: parent.id,
        task: { ...parent, title: "Parent v2", version: 2, updatedAt: "2026-11-30T00:02:00.000Z" },
        occurredAt: "2026-11-30T00:02:00.000Z",
        cursor: "30",
      });
      expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-subtask-title]")?.value,
      ).toBe("Draft Subtask Name");

      // 3. Editing title without changing assignee omits assigneeId from PATCH (#4747595349).
      const titleInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-title]",
      )!;
      titleInput.value = "Parent v2 Edited";
      titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      pane.element.querySelector<HTMLButtonElement>("[data-task-pane-save]")!.click();
      await vi.waitFor(() => expect(patchPayloads).toHaveLength(1));
      expect(patchPayloads[0]).not.toHaveProperty("assigneeId");
      expect(patchPayloads[0]?.title).toBe("Parent v2 Edited");
    } finally {
      pane.destroy();
    }
  });

  it("guards subtask input during creation, renders Board loadError, and preserves done status on Mark incomplete (4747734577 / 4747734580 / 4747734586)", async () => {
    const win = installDom();
    const stsDone = "sts_00000000000000000000000090" as StatusId;
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
      { id: stsDone, projectId: prjAId, name: "Done", category: "done", position: 1 },
    ]);

    // 1. Board renders loadError alert instead of empty columns (#4747734580)
    const boardEl = renderBoardView({
      project: projectA,
      tasks: [],
      i18n: createI18n(),
      loadError: "Failed to load tasks",
      selectedTaskId: null,
      onSelectTask: vi.fn(),
      onRefresh: vi.fn(),
    });
    expect(boardEl.querySelector("[data-task-load-error]")?.textContent).toBe(
      "Failed to load tasks",
    );
    expect(boardEl.querySelector("[data-board-column]")).toBeNull();
    expect(boardEl.querySelector("[data-task-count]")).toBeNull();

    // 2. Task with done status + completedAt: Mark incomplete clears only completedAt (#4747734586)
    // 3. Subtask creation disables input while pending and preserves any newer draft (#4747734577)
    const completedTask = task("tsk_00000000000000000000000070", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsDone,
      completedAt: "2026-11-30T10:00:00.000Z",
      title: "Completed Task",
      version: 1,
    });
    const createdSubtask = task("tsk_00000000000000000000000071", "b", {
      projectId: null,
      effectiveProjectId: prjAId,
      parentTaskId: completedTask.id,
      statusId: stsATodo,
      title: "Pending Subtask",
      version: 1,
    });
    let resolveSubtaskCreate!: (res: Response) => void;
    const createDeferred = new Promise<Response>((resolve) => {
      resolveSubtaskCreate = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${completedTask.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: completedTask });
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${completedTask.id}`) {
          const patch = JSON.parse(String(init?.body));
          expect(patch).toEqual({ completedAt: null, expectedVersion: 1 });
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: {
            ...completedTask, completedAt: patch.completedAt, version: 2,
          } });
        }
        if (method === "POST" && url.pathname === `/api/v1/projects/${prjAId}/tasks`) {
          return createDeferred;
        }
        if (method === "GET" && url.pathname === `/api/v1/projects/${prjAId}/tasks`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [completedTask, createdSubtask] });
        }
        if (method === "GET" && url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: completedTask.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [completedTask],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-complete-toggle]")).not.toBeNull(),
      );

      // Click Mark incomplete -> clears completedAt without moving the workflow
      const toggleBtn = pane.element.querySelector<HTMLButtonElement>(
        "[data-task-pane-complete-toggle]",
      )!;
      toggleBtn.click();
      await vi.waitFor(() => expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-completed-at]")?.value,
      ).toBe(""));
      expect(
        pane.element.querySelector<HTMLSelectElement>("[data-task-pane-status]")?.value,
      ).toBe(stsDone);

      // Submit subtask creation -> input is disabled while pending
      const subInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-subtask-title]",
      )!;
      subInput.value = "Pending Subtask";
      subInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      pane.element
        .querySelector<HTMLFormElement>("[data-task-pane-subtask-form]")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      expect(subInput.disabled).toBe(true);

      // Even if a clean parent SSE update rebuilds the form while creation is in flight,
      // the newly mounted controls must re-enable and clear on completion (#4747809778).
      // (Reset dirty state via sync/save? Here we test with a clean second pane below.)
      resolveSubtaskCreate(jsonRes({ contractVersion: CONTRACT_VERSION, task: createdSubtask }, 201));
      await vi.waitFor(() => expect(subInput.disabled).toBe(false));
      expect(subInput.value).toBe("");
    } finally {
      pane.destroy();
    }

    // Separate clean parent pane: SSE rerenders subtask form while creation is in flight (#4747809778)
    let resolveInFlightSubtask!: (res: Response) => void;
    const inFlightDeferred = new Promise<Response>((resolve) => {
      resolveInFlightSubtask = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${completedTask.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: completedTask });
        }
        if (method === "POST" && url.pathname === `/api/v1/projects/${prjAId}/tasks`) {
          return inFlightDeferred;
        }
        if (method === "GET" && url.pathname === `/api/v1/projects/${prjAId}/tasks`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [completedTask, createdSubtask] });
        }
        if (method === "GET" && url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const cleanPane = new TaskPaneController({
      taskId: completedTask.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [completedTask],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(cleanPane.element);
    try {
      await vi.waitFor(() =>
        expect(cleanPane.element.querySelector("[data-task-pane-subtask-title]")).not.toBeNull(),
      );
      const originalInput = cleanPane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-subtask-title]",
      )!;
      originalInput.value = "Pending Across SSE";
      originalInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      cleanPane.element
        .querySelector<HTMLFormElement>("[data-task-pane-subtask-form]")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);

      // Clean parent SSE arrives and rebuilds the form with fresh disabled controls
      cleanPane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_clean_parent_rerender",
        eventType: "task.updated",
        workspaceId: completedTask.workspaceId,
        projectId: prjAId,
        taskId: completedTask.id,
        task: { ...completedTask, title: "Updated While Subtask Pending", version: 2 },
        occurredAt: "2026-11-30T10:05:00.000Z",
        cursor: "40",
      });
      const rebuiltInput = cleanPane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-subtask-title]",
      )!;
      const rebuiltButton = cleanPane.element.querySelector<HTMLButtonElement>(
        "[data-task-pane-subtask-create]",
      )!;
      expect(rebuiltInput).not.toBe(originalInput);
      expect(rebuiltInput.disabled).toBe(true);
      expect(rebuiltButton.disabled).toBe(true);

      // Now subtask creation finishes — rebuilt visible controls must re-enable and clear
      resolveInFlightSubtask(jsonRes({ contractVersion: CONTRACT_VERSION, task: createdSubtask }, 201));
      await vi.waitFor(() => expect(rebuiltInput.disabled).toBe(false));
      expect(rebuiltButton.disabled).toBe(false);
      expect(rebuiltInput.value).toBe("");
      expect(rebuiltButton.textContent).not.toContain("Adding");
    } finally {
      cleanPane.destroy();
    }
  });

  it("buffers realtime updates/deletes during initial load and includes subtask-title draft in hasUnsavedChanges (4747851626 / 4747851632)", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const tV1 = task("tsk_00000000000000000000000080", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Loaded v1",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });
    const tV2 = {
      ...tV1,
      title: "SSE v2 During Load",
      version: 2,
      updatedAt: "2026-11-30T00:02:00.000Z",
    };

    // Case 1: SSE task.updated arrives while initial getTask() is pending
    let resolveLoad1!: (res: Response) => void;
    const load1Deferred = new Promise<Response>((resolve) => {
      resolveLoad1 = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${tV1.id}`) return load1Deferred;
        if (url.pathname.endsWith("/tasks")) return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [] });
        if (url.pathname.endsWith("/members")) return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const pane1 = new TaskPaneController({
      taskId: tV1.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [tV1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane1.element);
    try {
      // Deliver SSE v2 BEFORE initial getTask() resolves
      pane1.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_buffered_v2",
        eventType: "task.updated",
        workspaceId: tV1.workspaceId,
        projectId: prjAId,
        taskId: tV1.id,
        task: tV2,
        occurredAt: "2026-11-30T00:02:00.000Z",
        cursor: "50",
      });
      resolveLoad1(jsonRes({ contractVersion: CONTRACT_VERSION, task: tV1 }));

      await vi.waitFor(() =>
        expect(
          pane1.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
        ).toBe("SSE v2 During Load"),
      );
      expect(
        pane1.element.querySelector("[data-task-pane-version]")?.textContent,
      ).toContain("2");

      // Typing into subtask title input triggers hasUnsavedChanges() for navigation protection (#4747851632)
      expect(pane1.hasUnsavedChanges()).toBe(false);
      const subInput = pane1.element.querySelector<HTMLInputElement>(
        "[data-task-pane-subtask-title]",
      )!;
      subInput.value = "Draft Subtask Only";
      subInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      expect(pane1.hasUnsavedChanges()).toBe(true);

      subInput.value = "   ";
      subInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      expect(pane1.hasUnsavedChanges()).toBe(false);
    } finally {
      pane1.destroy();
    }

    // Case 2: SSE task.deleted arrives while initial getTask() is pending
    let resolveLoad2!: (res: Response) => void;
    const load2Deferred = new Promise<Response>((resolve) => {
      resolveLoad2 = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${tV1.id}`) return load2Deferred;
        if (url.pathname.endsWith("/tasks")) return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [] });
        if (url.pathname.endsWith("/members")) return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const pane2 = new TaskPaneController({
      taskId: tV1.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [tV1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane2.element);
    try {
      pane2.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_buffered_del",
        eventType: "task.deleted",
        workspaceId: tV1.workspaceId,
        projectId: prjAId,
        taskId: tV1.id,
        occurredAt: "2026-11-30T00:03:00.000Z",
        cursor: "51",
      });
      resolveLoad2(jsonRes({ contractVersion: CONTRACT_VERSION, task: tV1 }));

      await vi.waitFor(() =>
        expect(pane2.element.querySelector("[data-task-pane-deleted]")).not.toBeNull(),
      );
      expect(
        pane2.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.disabled,
      ).toBe(true);
    } finally {
      pane2.destroy();
    }
  });

  it("blocks parent move while subtask-title draft is pending and rejects superseded loadSubtasks responses (4748463898 / 4748463903)", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const projectB = makeProject(prjBId, "B", [
      { id: stsBDoing, projectId: prjBId, name: "Doing B", category: "in_progress", position: 0 },
    ]);
    const parent = task("tsk_00000000000000000000000085", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Parent Move Guard",
      version: 1,
    });
    const newChild = task("tsk_00000000000000000000000086", "b", {
      projectId: null,
      effectiveProjectId: prjAId,
      parentTaskId: parent.id,
      statusId: stsATodo,
      title: "Fresh SSE Child",
      version: 1,
    });

    let listCallCount = 0;
    let resolveStaleSubtaskList!: (res: Response) => void;
    const staleListDeferred = new Promise<Response>((resolve) => {
      resolveStaleSubtaskList = resolve;
    });
    let moveCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${parent.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: parent });
        }
        if (method === "GET" && url.pathname === `/api/v1/projects/${prjAId}/tasks`) {
          listCallCount += 1;
          if (listCallCount === 1) {
            // Initial loadSubtasks() is slow and returns empty list AFTER SSE child list resolves
            return staleListDeferred;
          }
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [parent, newChild] });
        }
        if (method === "POST" && url.pathname === `/api/v1/tasks/${parent.id}/move`) {
          moveCalls += 1;
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task: { ...parent, projectId: prjBId, effectiveProjectId: prjBId, statusId: stsBDoing, version: 2 },
          });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: parent.id,
      project: projectA,
      projects: [projectA, projectB],
      getProjects: () => [projectA, projectB],
      getTasks: () => [parent],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() => expect(listCallCount).toBe(1));

      // Child SSE arrives while initial loadSubtasks() is still pending -> second fetch succeeds with newChild
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_new_child_race",
        eventType: "task.created",
        workspaceId: parent.workspaceId,
        projectId: prjAId,
        taskId: newChild.id,
        task: newChild,
        occurredAt: "2026-11-30T00:04:00.000Z",
        cursor: "60",
      });
      await vi.waitFor(() =>
        expect(
          pane.element.querySelector(`[data-task-pane-subtask="${newChild.id}"]`),
        ).not.toBeNull(),
      );

      // Now the older initial loadSubtasks() resolves with an empty list — must NOT erase newChild (#4748463903)
      resolveStaleSubtaskList(jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [parent] }));
      await new Promise((r) => setTimeout(r, 20));
      expect(
        pane.element.querySelector(`[data-task-pane-subtask="${newChild.id}"]`),
      ).not.toBeNull();

      // Typing a subtask title blocks moving the parent until submitted/cleared (#4748463898)
      const subInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-subtask-title]",
      )!;
      subInput.value = "Unsaved Subtask Draft";
      subInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

      const moveSelect = pane.element.querySelector<HTMLSelectElement>(
        "[data-task-pane-move-project]",
      )!;
      moveSelect.value = prjBId;
      pane.element
        .querySelector<HTMLFormElement>("[data-task-pane-move-form]")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      await new Promise((r) => setTimeout(r, 20));
      expect(moveCalls).toBe(0);
      expect(subInput.value).toBe("Unsaved Subtask Draft");
    } finally {
      pane.destroy();
    }
  });

  it("disables Clear due and completion toggle during project move and restores mounted Save button after failed PATCH across SSE rerender (4748523716 / 4748523725)", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const projectB = makeProject(prjBId, "B", [
      { id: stsBDoing, projectId: prjBId, name: "Doing B", category: "in_progress", position: 0 },
    ]);
    const t1 = task("tsk_00000000000000000000000090", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      dueOn: "2026-12-20",
      title: "Move & Save Lock Task",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });

    let resolveMove!: (res: Response) => void;
    const moveDeferred = new Promise<Response>((resolve) => {
      resolveMove = resolve;
    });
    let resolvePatch!: (res: Response) => void;
    const patchDeferred = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${t1.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: t1 });
        }
        if (method === "POST" && url.pathname === `/api/v1/tasks/${t1.id}/move`) {
          return moveDeferred;
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${t1.id}`) {
          return patchDeferred;
        }
        if (url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [t1] });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: t1.id,
      project: projectA,
      projects: [projectA, projectB],
      getProjects: () => [projectA, projectB],
      getTasks: () => [t1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-clear-due]")).not.toBeNull(),
      );

      // 1. Start move -> Clear due & complete toggle must be disabled immediately AND after SSE rerender (#4748523716)
      const moveSelect = pane.element.querySelector<HTMLSelectElement>(
        "[data-task-pane-move-project]",
      )!;
      moveSelect.value = prjBId;
      pane.element
        .querySelector<HTMLFormElement>("[data-task-pane-move-form]")!
        .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);

      expect(
        pane.element.querySelector<HTMLButtonElement>("[data-task-pane-clear-due]")?.disabled,
      ).toBe(true);
      expect(
        pane.element.querySelector<HTMLButtonElement>("[data-task-pane-complete-toggle]")?.disabled,
      ).toBe(true);

      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_move_sse",
        eventType: "task.updated",
        workspaceId: t1.workspaceId,
        projectId: prjAId,
        taskId: t1.id,
        task: { ...t1, title: "Updated Mid-Move", version: 2, updatedAt: "2026-11-30T00:02:00.000Z" },
        occurredAt: "2026-11-30T00:02:00.000Z",
        cursor: "70",
      });
      expect(
        pane.element.querySelector<HTMLButtonElement>("[data-task-pane-clear-due]")?.disabled,
      ).toBe(true);
      expect(
        pane.element.querySelector<HTMLButtonElement>("[data-task-pane-complete-toggle]")?.disabled,
      ).toBe(true);
      expect(pane.hasUnsavedChanges()).toBe(false);

      // Move fails with 409 -> all currently mounted controls restore
      resolveMove(
        jsonRes(
          {
            contractVersion: CONTRACT_VERSION,
            error: {
              code: "VERSION_CONFLICT",
              messageKey: "error.versionConflict",
              currentVersion: 2,
            },
          },
          409,
        ),
      );
      await vi.waitFor(() =>
        expect(
          pane.element.querySelector<HTMLButtonElement>("[data-task-pane-clear-due]")?.disabled,
        ).toBe(false),
      );
      expect(
        pane.element.querySelector<HTMLButtonElement>("[data-task-pane-complete-toggle]")?.disabled,
      ).toBe(false);

      // 2. Click Save on clean pane, SSE rebuilds form with a fresh disabled Save button,
      //    then PATCH returns 409 -> newly mounted Save button must re-enable (#4748523725)
      const originalSaveBtn = pane.element.querySelector<HTMLButtonElement>(
        "[data-task-pane-save]",
      )!;
      originalSaveBtn.click();
      expect(originalSaveBtn.disabled).toBe(true);

      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_save_sse",
        eventType: "task.updated",
        workspaceId: t1.workspaceId,
        projectId: prjAId,
        taskId: t1.id,
        task: { ...t1, title: "Updated Mid-Save", version: 3, updatedAt: "2026-11-30T00:03:00.000Z" },
        occurredAt: "2026-11-30T00:03:00.000Z",
        cursor: "71",
      });
      const rebuiltSaveBtn = pane.element.querySelector<HTMLButtonElement>(
        "[data-task-pane-save]",
      )!;
      expect(rebuiltSaveBtn).not.toBe(originalSaveBtn);
      expect(rebuiltSaveBtn.disabled).toBe(true);

      resolvePatch(
        jsonRes(
          {
            contractVersion: CONTRACT_VERSION,
            error: {
              code: "VERSION_CONFLICT",
              messageKey: "error.versionConflict",
              currentVersion: 3,
            },
          },
          409,
        ),
      );
      await vi.waitFor(() => expect(rebuiltSaveBtn.disabled).toBe(false));
      expect(rebuiltSaveBtn.textContent).not.toContain("Saving");
    } finally {
      pane.destroy();
    }
  });

  it("refreshes project metadata in reconcileTask even when the task snapshot itself is unchanged (4748590980)", async () => {
    const win = installDom();
    const stsDelayedNew = "sts_00000000000000000000000095" as StatusId;
    let projects = [
      makeProject(prjAId, "A", [
        { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
      ]),
    ];
    const tV1 = task("tsk_00000000000000000000000092", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Metadata Race Task",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });
    const tV2WithNewStatus = {
      ...tV1,
      statusId: stsDelayedNew,
      version: 2,
      updatedAt: "2026-11-30T00:02:00.000Z",
    };

    const patches: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${tV1.id}` && init?.method === "PATCH") {
          const patch = JSON.parse(String(init.body));
          patches.push(patch);
          return jsonRes({ contractVersion: CONTRACT_VERSION,
            task: { ...tV2WithNewStatus, ...patch, version: 4 } });
        }
        if (url.pathname === `/api/v1/tasks/${tV1.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: tV1 });
        }
        if (url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [tV1] });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: tV1.id,
      project: projects[0]!,
      projects,
      getProjects: () => projects,
      getTasks: () => [tV1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-status]")).not.toBeNull(),
      );

      // SSE delivers task v2 with stsDelayedNew BEFORE workspace reload adds stsDelayedNew to projects
      const update: RealtimeChangeEventDto = {
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_new_status_before_meta",
        eventType: "task.updated",
        workspaceId: tV1.workspaceId,
        projectId: prjAId,
        taskId: tV1.id,
        task: tV2WithNewStatus,
        occurredAt: "2026-11-30T00:02:00.000Z",
        cursor: "80",
      };
      pane.handleRealtimeEvent(update);
      expect(
        pane.element.querySelector<HTMLSelectElement>("[data-task-pane-status]")?.value,
      ).toBe("");

      // Workspace reload subsequently adds stsDelayedNew and reconciles the SAME task snapshot (v2)
      projects = [
        makeProject(prjAId, "A", [
          { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
          { id: stsDelayedNew, projectId: prjAId, name: "QA", category: "in_progress", position: 1 },
        ]),
      ];
      pane.reconcileTask(tV2WithNewStatus);

      expect(
        pane.element.querySelector<HTMLSelectElement>("[data-task-pane-status]")?.value,
      ).toBe(stsDelayedNew);

      // A delayed copy of the task may arrive after project metadata changes.
      // The task is identical, but the form still needs to rebind its statuses.
      projects = projects.map(project => ({
        ...project,
        statuses: project.statuses.map(status =>
          status.id === stsDelayedNew ? { ...status, name: "Review" } : status),
      }));
      pane.handleRealtimeEvent({ ...update, task: { ...tV2WithNewStatus } });
      expect(pane.element.querySelector("[data-task-pane-status]")?.textContent).toContain("Review");

      // Another metadata lag during a grouped title + completion edit must
      // never clear the status simply because the select has no matching option.
      projects = projects.map(project => ({
        ...project, statuses: project.statuses.filter(status => status.id !== stsDelayedNew),
      }));
      pane.reconcileTask({ ...tV2WithNewStatus, version: 3 });
      expect(pane.element.querySelector<HTMLSelectElement>("[data-task-pane-status]")?.value).toBe("");
      const title = pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")!;
      title.value = "Preserve QA";
      title.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      pane.element.querySelector<HTMLButtonElement>("[data-task-pane-complete-toggle]")!.click();
      await vi.waitFor(() => expect(patches).toHaveLength(1));
      expect(patches[0]).toMatchObject({ title: "Preserve QA", completedAt: expect.any(String), expectedVersion: 3 });
      expect(patches[0]).not.toHaveProperty("statusId");
    } finally {
      pane.destroy();
    }
  });

  it("preserves edits made while Reload Latest is pending and ignores reload responses after realtime deletion (4748654846 / 4748654851)", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const tV1 = task("tsk_00000000000000000000000096", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Reload Task v1",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });
    const tV2 = {
      ...tV1,
      title: "Reload Task v2",
      version: 2,
      updatedAt: "2026-11-30T00:02:00.000Z",
    };

    let getCount = 0;
    let resolveReload1!: (res: Response) => void;
    const reload1Deferred = new Promise<Response>((resolve) => {
      resolveReload1 = resolve;
    });
    let resolveReload2!: (res: Response) => void;
    const reload2Deferred = new Promise<Response>((resolve) => {
      resolveReload2 = resolve;
    });
    const published: TaskDto[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${tV1.id}`) {
          getCount += 1;
          if (getCount === 1) return jsonRes({ contractVersion: CONTRACT_VERSION, task: tV1 });
          if (getCount === 2) return reload1Deferred;
          return reload2Deferred;
        }
        if (url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [tV1] });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: tV1.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [tV1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: (saved) => published.push(saved),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-title]")).not.toBeNull(),
      );

      // Make pane dirty and trigger remote-update banner
      const titleInput = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-title]",
      )!;
      titleInput.value = "First Draft";
      titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_remote_for_reload",
        eventType: "task.updated",
        workspaceId: tV1.workspaceId,
        projectId: prjAId,
        taskId: tV1.id,
        task: tV2,
        occurredAt: "2026-11-30T00:02:00.000Z",
        cursor: "90",
      });
      await vi.waitFor(() =>
        expect(pane.element.querySelector("[data-task-pane-reload-latest]")).not.toBeNull(),
      );

      // 1. Click Reload Latest, then edit title BEFORE getTask resolves -> post-click edit must be preserved (#4748654846)
      pane.element.querySelector<HTMLButtonElement>("[data-task-pane-reload-latest]")!.click();
      await vi.waitFor(() => expect(getCount).toBe(2));
      titleInput.value = "Edited While Reloading";
      titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

      resolveReload1(jsonRes({ contractVersion: CONTRACT_VERSION, task: tV2 }));
      await vi.waitFor(() => expect(published).toHaveLength(1));
      expect(titleInput.value).toBe("Edited While Reloading");
      expect(pane.hasUnsavedChanges()).toBe(true);
      expect(pane.element.querySelector("[data-task-pane-remote-update]")).not.toBeNull();

      // 2. Click Reload Latest again, then task.deleted SSE arrives BEFORE getTask resolves -> stale reload ignored (#4748654851)
      pane.element.querySelector<HTMLButtonElement>("[data-task-pane-reload-latest]")!.click();
      await vi.waitFor(() => expect(getCount).toBe(3));
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_deleted_during_reload",
        eventType: "task.deleted",
        workspaceId: tV1.workspaceId,
        projectId: prjAId,
        taskId: tV1.id,
        occurredAt: "2026-11-30T00:03:00.000Z",
        cursor: "91",
      });
      expect(pane.element.querySelector("[data-task-pane-deleted]")).not.toBeNull();

      resolveReload2(jsonRes({ contractVersion: CONTRACT_VERSION, task: tV2 }));
      await new Promise((r) => setTimeout(r, 20));
      // Must NOT re-publish deleted task into shell or re-enable form
      expect(published).toHaveLength(1);
      expect(titleInput.disabled).toBe(true);
    } finally {
      pane.destroy();
    }
  });

  it("re-enables attachment upload input after mid-upload renderForm and prevents stale initial GET from clobbering uploaded attachment (4762470319 / 4762470325)", async () => {
    const win = installDom();
    const projectA = makeProject(prjAId, "A", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const tV1 = task("tsk_00000000000000000000000097", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Attachment Race v1",
      version: 1,
      updatedAt: "2026-11-30T00:01:00.000Z",
    });
    const tV2 = {
      ...tV1,
      title: "Attachment Race v2",
      version: 2,
      updatedAt: "2026-11-30T00:02:00.000Z",
    };
    const uploadedAttachment = {
      id: "att_00000000000000000000000001",
      workspaceId: tV1.workspaceId,
      projectId: prjAId,
      ownerType: "task",
      ownerId: tV1.id,
      filename: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 68,
      sha256: "a".repeat(64),
      isInlineImage: true,
      version: 1,
      url: "/api/v1/attachments/att_00000000000000000000000001",
      uploadedBy: null,
      createdAt: "2026-11-30T00:02:00.000Z",
      deletedAt: null,
    };

    let listCallCount = 0;
    let resolveInitialList!: (res: Response) => void;
    const initialListDeferred = new Promise<Response>((resolve) => {
      resolveInitialList = resolve;
    });
    let resolveUpload!: (res: Response) => void;
    const uploadDeferred = new Promise<Response>((resolve) => {
      resolveUpload = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.pathname === `/api/v1/tasks/${tV1.id}` && method === "GET") {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: tV1 });
        }
        if (url.pathname === `/api/v1/tasks/${tV1.id}/attachments` && method === "GET") {
          listCallCount += 1;
          if (listCallCount === 1) {
            return initialListDeferred;
          }
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            attachments: [uploadedAttachment],
          });
        }
        if (url.pathname === "/api/v1/attachments" && method === "POST") {
          return uploadDeferred;
        }
        if (url.pathname.endsWith("/tasks")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [tV1] });
        }
        if (url.pathname.endsWith("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const pane = new TaskPaneController({
      taskId: tV1.id,
      project: projectA,
      projects: [projectA],
      getProjects: () => [projectA],
      getTasks: () => [tV1],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    try {
      await vi.waitFor(() =>
        expect(
          pane.element.querySelector("[data-task-pane-attachment-input]"),
        ).not.toBeNull(),
      );
      expect(listCallCount).toBe(1);

      // Trigger file upload while the initial GET /attachments is still pending.
      const input = pane.element.querySelector<HTMLInputElement>(
        "[data-task-pane-attachment-input]",
      )!;
      const file = new File(["png-bytes"], "diagram.png", { type: "image/png" });
      Object.defineProperty(input, "files", {
        value: [file],
        configurable: true,
      });
      input.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);

      await vi.waitFor(() =>
        expect(
          pane.element.querySelector<HTMLInputElement>(
            "[data-task-pane-attachment-input]",
          )?.disabled,
        ).toBe(true),
      );

      // Trigger a clean realtime update that runs renderForm() mid-upload.
      pane.handleRealtimeEvent({
        contractVersion: CONTRACT_VERSION,
        type: "change",
        eventId: "evt_mid_upload_render",
        eventType: "task.updated",
        workspaceId: tV1.workspaceId,
        projectId: prjAId,
        taskId: tV1.id,
        task: tV2,
        occurredAt: "2026-11-30T00:02:00.000Z",
        cursor: "95",
      });
      expect(
        pane.element.querySelector<HTMLInputElement>(
          "[data-task-pane-attachment-input]",
        )?.disabled,
      ).toBe(true);

      // Complete upload before the initial GET resolves.
      resolveUpload(
        jsonRes(
          { contractVersion: CONTRACT_VERSION, attachment: uploadedAttachment },
          201,
        ),
      );

      // Input MUST be re-enabled and uploaded attachment rendered.
      await vi.waitFor(() => {
        const refreshedInput = pane.element.querySelector<HTMLInputElement>(
          "[data-task-pane-attachment-input]",
        );
        expect(refreshedInput?.disabled).toBe(false);
        expect(
          pane.element.querySelector(
            `[data-attachment-id="${uploadedAttachment.id}"]`,
          ),
        ).not.toBeNull();
      });

      // Now let the stale initial GET (empty list) resolve late — it MUST NOT overwrite the attachment.
      resolveInitialList(
        jsonRes({ contractVersion: CONTRACT_VERSION, attachments: [] }),
      );
      await new Promise((r) => setTimeout(r, 20));

      expect(
        pane.element.querySelector(
          `[data-attachment-id="${uploadedAttachment.id}"]`,
        ),
      ).not.toBeNull();
    } finally {
      pane.destroy();
    }
  });

  it("does not loop syncFromServer when an already-applied due-change request differs from a manually edited due date", async () => {
    const win = installDom();
    const project = makeProject(prjAId, "Due Change Project", [
      { id: stsATodo, projectId: prjAId, name: "To Do", category: "todo", position: 0 },
    ]);
    const editedTask = task("tsk_00000000000000000000000098", "a", {
      projectId: prjAId,
      effectiveProjectId: prjAId,
      statusId: stsATodo,
      title: "Edited After Apply",
      dueOn: "2027-03-01",
      version: 4,
    });
    let taskGets = 0;
    let dueChangeGets = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${editedTask.id}`) {
          taskGets += 1;
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: editedTask });
        }
        if (url.pathname === `/api/v1/tasks/${editedTask.id}/due-change-requests`) {
          dueChangeGets += 1;
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            items: [
              {
                operationId: "opr_00000000000000000000000001",
                taskRef: editedTask.id,
                requestedDueOn: "2027-02-21",
                previousDueOn: "2027-01-31",
                status: "applied",
                calendar: { status: "reflected", reference: "cal-1" },
                approvalRequestId: "apr_00000000000000000000000001",
                requesterUserId: "usr_00000000000000000000000001",
                createdAt: "2027-01-04T09:00:00.000Z",
                updatedAt: "2027-01-04T10:00:00.000Z",
              },
            ],
          });
        }
        if (url.pathname === `/api/v1/tasks/${editedTask.id}/approvals`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.pathname === `/api/v1/tasks/${editedTask.id}/dependencies`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            blockers: [],
            blocking: [],
          });
        }
        if (url.pathname === `/api/v1/tasks/${editedTask.id}/attachments`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, attachments: [] });
        }
        if (url.pathname === `/api/v1/projects/${prjAId}/tasks`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [editedTask] });
        }
        if (url.pathname === `/api/v1/projects/${prjAId}/members`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (url.pathname === `/api/v1/tasks/${editedTask.id}/timeline`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            items: [],
            nextCursor: null,
          });
        }
        return jsonRes({}, 404);
      }),
    );

    const pane = new TaskPaneController({
      taskId: editedTask.id,
      project,
      projects: [project],
      i18n: createI18n(),
      canWrite: true,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.replaceChildren(pane.element);
    try {
      await vi.waitFor(() => {
        expect(
          pane.element.querySelector("[data-due-change-status]")?.textContent,
        ).toBe("Due date updated and reflected to the calendar");
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(taskGets).toBe(1);
      expect(dueChangeGets).toBe(1);
    } finally {
      pane.destroy();
    }
  });
});
