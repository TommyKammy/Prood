import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CustomFieldDefinitionDto,
  ProjectDto,
  TaskDto,
} from "@prood/contracts";
import {
  sanitizeProjectViewLayout,
  isCustomFieldOptionColor,
  isCustomFieldType,
  matchesTaskFilter,
  parseCustomFieldFilterTokens,
  resolveTaskFilter,
  validateCustomFieldDescription,
  validateCustomFieldName,
  validateCustomFieldOptions,
  validateCustomFieldValue,
  type CustomFieldId,
  type CustomFieldOptionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
  type ProjectId,
} from "@prood/domain";
import { insertColumn, listColumns, readPersonal, sharedColumns, snapshot } from "../../apps/web/src/task-list/column-layout.js";
import type { TaskListViewOptions } from "../../apps/web/src/task-list/state.js";
import { TaskPaneCustomFieldsSection } from "../../apps/web/src/task-pane/custom-fields-section.js";
import {
  applyTaskPaneRealtimeState,
  createI18n,
  initialTaskPaneState,
  TaskPaneController,
} from "@prood/web";
import type { TaskPaneSectionHost } from "../../apps/web/src/task-pane/types.js";
import {
  taskFiltersToViewTabFilters,
  viewTabFiltersToTaskFilters,
} from "../../apps/web/src/project-view-tabs.js";

const nextOptId = () => {
  let seq = 0;
  return (): CustomFieldOptionId =>
    `cfo_01hqw4k0g5j9z00000000000${String(++seq).padStart(2, "0")}` as CustomFieldOptionId;
};

describe("Stage 5B PR 38 — Custom fields domain helpers", () => {
  it("validates types, names, descriptions, and colors", () => {
    expect(isCustomFieldType("text")).toBe(true);
    expect(isCustomFieldType("multi_select")).toBe(true);
    expect(isCustomFieldType("unknown")).toBe(false);
    expect(isCustomFieldOptionColor("blue")).toBe(true);
    expect(isCustomFieldOptionColor("neon")).toBe(false);

    expect(validateCustomFieldName("  Priority  ")).toBe("Priority");
    expect(validateCustomFieldName("   ")).toBeNull();
    expect(validateCustomFieldName("x".repeat(81))).toBeNull();

    expect(validateCustomFieldDescription(undefined)).toBe("");
    expect(validateCustomFieldDescription("  Story size  ")).toBe("Story size");
    expect(validateCustomFieldDescription("a".repeat(401))).toBeNull();
  });

  it("normalizes options and rejects duplicate labels or invalid IDs", () => {
    const gen = nextOptId();
    const ok = validateCustomFieldOptions(
      [
        { label: " High ", color: "red" },
        { label: "Low", color: "slate" },
      ],
      gen,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.options).toHaveLength(2);
      expect(ok.options[0]?.position).toBe(0);
      expect(ok.options[1]?.label).toBe("Low");
    }

    expect(
      validateCustomFieldOptions(
        [{ label: "High" }, { label: "high" }],
        nextOptId(),
      ),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldOptions(
        [{ id: "bad_id", label: "High" }],
        nextOptId(),
      ),
    ).toEqual({ ok: false });
    expect(validateCustomFieldOptions([], nextOptId())).toEqual({ ok: false });
  });

  it("validates all 7 typed values including required and archived option guards", () => {
    const optA = "cfo_01hqw4k0g5j9z0000000000001" as CustomFieldOptionId;
    const optB = "cfo_01hqw4k0g5j9z0000000000002" as CustomFieldOptionId;
    const options = [
      { id: optA, label: "Active", color: "green" as const, position: 0, archived: false },
      { id: optB, label: "Archived", color: "slate" as const, position: 1, archived: true },
    ];
    const usr1 = "usr_01hqw4k0g5j9z0000000000001" as UserId;

    expect(
      validateCustomFieldValue({ fieldType: "text", required: true, options: [], rawValue: null }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "text", required: false, options: [], rawValue: null }),
    ).toEqual({ ok: true, cleared: true, value: null });
    expect(
      validateCustomFieldValue({ fieldType: "number", required: true, options: [], rawValue: -0 }),
    ).toMatchObject({ ok: true, value: 0, numberValue: 0 });
    expect(
      validateCustomFieldValue({ fieldType: "number", required: true, options: [], rawValue: Number.NaN }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "date", required: true, options: [], rawValue: "2026-12-08" }),
    ).toMatchObject({ ok: true, dateValue: "2026-12-08" });
    expect(
      validateCustomFieldValue({ fieldType: "date", required: true, options: [], rawValue: "not-a-date" }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "user", required: true, options: [], rawValue: usr1 }),
    ).toMatchObject({ ok: true, userValue: usr1 });
    expect(
      validateCustomFieldValue({ fieldType: "boolean", required: true, options: [], rawValue: true }),
    ).toMatchObject({ ok: true, boolValue: true });
    expect(
      validateCustomFieldValue({ fieldType: "single_select", required: true, options, rawValue: optA }),
    ).toMatchObject({ ok: true, optionId: optA });
    expect(
      validateCustomFieldValue({ fieldType: "single_select", required: true, options, rawValue: optB }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "multi_select", required: true, options, rawValue: [optA] }),
    ).toMatchObject({ ok: true, multiOptionIds: [optA] });
    expect(
      validateCustomFieldValue({ fieldType: "multi_select", required: false, options, rawValue: [] }),
    ).toEqual({ ok: true, cleared: true, value: null });
  });

  it("parses cf filter tokens and evaluates matchesTaskFilter parity", () => {
    const cfd1 = "cfd_01hqw4k0g5j9z0000000000001" as CustomFieldId;
    const cfd2 = "cfd_01hqw4k0g5j9z0000000000002" as CustomFieldId;
    const optA = "cfo_01hqw4k0g5j9z0000000000001" as CustomFieldOptionId;

    expect(parseCustomFieldFilterTokens(`${cfd1}:__empty__`)).toEqual({
      ok: true,
      tokens: [{ fieldId: cfd1, rawValue: "__empty__" }],
    });
    expect(parseCustomFieldFilterTokens(`${cfd1}: padded `)).toEqual({
      ok: true,
      tokens: [{ fieldId: cfd1, rawValue: " padded " }],
    });
    expect(parseCustomFieldFilterTokens(`${cfd1}:   `)).toEqual({
      ok: true,
      tokens: [{ fieldId: cfd1, rawValue: "   " }],
    });
    expect(parseCustomFieldFilterTokens(`${cfd1}:`)).toEqual({ ok: false });
    expect(parseCustomFieldFilterTokens("bad_id:foo")).toEqual({ ok: false });
    expect(
      parseCustomFieldFilterTokens(
        Array.from({ length: 11 }, () => `${cfd1}:val`),
      ),
    ).toEqual({ ok: false });

    const base = resolveTaskFilter(
      {},
      { now: new Date("2026-12-08T00:00:00.000Z"), timezone: "UTC", actorUserId: null },
    );
    expect(base.ok).toBe(true);
    if (!base.ok) throw new Error("unreachable");

    const filter = {
      ...base.filter,
      customFields: [
        { fieldId: cfd1, fieldType: "multi_select" as const, optionId: optA },
        { fieldId: cfd2, fieldType: "number" as const, isEmpty: true },
      ],
    };
    const commonTask = {
      statusId: null,
      sectionId: null,
      assigneeId: null,
      createdBy: null,
      dueOn: null,
      completedAt: null,
      parentTaskId: null,
      deletedAt: null,
    };

    expect(
      matchesTaskFilter(
        { ...commonTask, customFields: { [cfd1]: [optA] } },
        filter,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilter(
        { ...commonTask, customFields: { [cfd1]: [optA], [cfd2]: 42 } },
        filter,
      ),
    ).toBe(false);
  });

  it("round-trips cf filters through project view tab conversions", () => {
    const cfd1 = "cfd_01hqw4k0g5j9z0000000000001" as CustomFieldId;
    const rawFilters = {
      status: "",
      assignee: "",
      dueBucket: "",
      completion: "all" as const,
      includeSubtasks: true,
      asOfDate: "",
      cf: [`${cfd1}:alpha`],
    };
    const serialized = taskFiltersToViewTabFilters(rawFilters);
    expect(serialized.cf).toEqual([`${cfd1}:alpha`]);
    const restored = viewTabFiltersToTaskFilters(serialized);
    expect(restored.cf).toEqual([`${cfd1}:alpha`]);
  });
});

describe("Stage 5B PR 38 — TaskPaneCustomFieldsSection guards", () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalDocument) {
      globalThis.document = originalDocument;
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
    globalThis.fetch = originalFetch;
  });

  it("preserves dirty drafts on forced refresh and submits only changed fields", async () => {
    const win = new Window();
    globalThis.document = win.document as unknown as Document;

    const wsId = "wks_01hqw4k0g5j9z0000000000001" as WorkspaceId;
    const prjId = "prj_01hqw4k0g5j9z0000000000001" as ProjectId;
    const taskId = "tsk_01hqw4k0g5j9z0000000000001" as TaskPublicId;
    const cfText = "cfd_01hqw4k0g5j9z0000000000001" as CustomFieldId;
    const cfSel = "cfd_01hqw4k0g5j9z0000000000002" as CustomFieldId;
    const optArchived = "cfo_01hqw4k0g5j9z0000000000001" as CustomFieldOptionId;
    const optActive = "cfo_01hqw4k0g5j9z0000000000002" as CustomFieldOptionId;

    const defs = [
      {
        id: cfText,
        workspaceId: wsId,
        projectId: prjId,
        name: "Notes",
        description: "",
        fieldType: "text",
        required: false,
        options: [],
        position: 0,
        version: 1,
        deletedAt: null,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
      {
        id: cfSel,
        workspaceId: wsId,
        projectId: prjId,
        name: "Stage",
        description: "",
        fieldType: "single_select",
        required: false,
        options: [
          { id: optArchived, label: "OldStage", color: "slate", position: 0, archived: true },
          { id: optActive, label: "NewStage", color: "green", position: 1, archived: false },
        ],
        position: 1,
        version: 1,
        deletedAt: null,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
    ];

    const putPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/custom-fields") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: prjId, fields: defs }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/members")) {
        return new Response(
          JSON.stringify({ contractVersion: 1, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/custom-fields") && init?.method === "PUT") {
        putPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            taskId,
            taskVersion: 2,
            customFields: { [cfText]: "Edited Note", [cfSel]: optArchived },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const root = win.document.createElement("div") as unknown as HTMLElement;
    const slot = win.document.createElement("div");
    slot.setAttribute("data-task-pane-custom-fields", "true");
    root.appendChild(slot as unknown as Node);

    const task: TaskDto = {
      id: taskId,
      version: 1,
      workspaceId: wsId,
      projectId: prjId,
      effectiveProjectId: prjId,
      parentTaskId: null,
      statusId: null,
      sectionId: null,
      issueKey: null,
      branchName: null,
      title: "Sample",
      description: "",
      assigneeId: null,
      createdBy: null,
      startOn: null,
      dueOn: null,
      completedAt: null,
      position: 0,
      sortOrder: "a0",
      taskKind: "task",
      progress: 0,
      cycleId: null,
      triageState: "none",
      triageSnoozedUntil: null,
      triageMergedIntoTaskId: null,
      customFields: { [cfText]: "Initial", [cfSel]: optArchived },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    const project = {
      id: prjId,
      workspaceId: wsId,
      name: "P1",
      visibility: "workspace",
      myRole: "admin",
      statuses: [],
    } as unknown as ProjectDto;

    const host: TaskPaneSectionHost = {
      element: root as unknown as HTMLElement,
      opts: {} as never,
      t: ((k: string) => k) as never,
      getProject: () => project,
      getState: () => ({
        task,
        baseVersion: 1,
        isDirty: false,
        remoteUpdate: false,
        deleted: false,
        conflictCurrentVersion: null,
      }),
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isSaving: () => false,
      setError: () => undefined,
      setNotice: () => undefined,
      renderBanners: () => undefined,
      refreshTimeline: () => undefined,
      syncFromServer: async () => undefined,
    };

    const section = new TaskPaneCustomFieldsSection(host);
    await section.load();

    // Archived historical value must still be visible & selected in dropdown
    const selEl = root.querySelector<HTMLSelectElement>(
      `[data-task-cf-input="${cfSel}"]`,
    )!;
    expect(selEl.value).toBe(optArchived);

    // Simulate user editing cfText without touching cfSel
    const textInput = root.querySelector<HTMLInputElement>(
      `[data-task-cf-input="${cfText}"]`,
    )!;
    textInput.value = "Edited Note";
    textInput.dispatchEvent(new win.Event("input") as unknown as Event);
    expect(section.hasUnsavedChanges()).toBe(true);

    // Forced refresh (e.g. from SSE project.custom_field.updated) must preserve dirty draft
    await section.load(true);
    expect(
      root.querySelector<HTMLInputElement>(`[data-task-cf-input="${cfText}"]`)?.value,
    ).toBe("Edited Note");

    // Rebuilding the slot (as renderForm does) and calling section.render() keeps controls mounted
    const newSlot = win.document.createElement("div");
    newSlot.setAttribute("data-task-pane-custom-fields", "true");
    root.replaceChildren(newSlot as unknown as Node);
    section.render();
    expect(
      root.querySelector<HTMLInputElement>(`[data-task-cf-input="${cfText}"]`)?.value,
    ).toBe("Edited Note");

    // Saving must submit ONLY cfText (never resubmitting unchanged archived cfSel)
    const saveBtn = root.querySelector<HTMLButtonElement>("[data-task-cf-save]")!;
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(putPayloads).toHaveLength(1);
    expect(putPayloads[0]?.values).toEqual({ [cfText]: "Edited Note" });
  });

  it("reconciles task snapshot on task.custom_fields.updated while preserving dirty custom-field edits", async () => {
    const win = new Window();
    globalThis.document = win.document as unknown as Document;

    const wsId = "wks_01hqw4k0g5j9z000000000010" as WorkspaceId;
    const prjId = "prj_01hqw4k0g5j9z000000000010" as ProjectId;
    const taskId = "tsk_01hqw4k0g5j9z000000000010" as TaskPublicId;
    const cfA = "cfd_01hqw4k0g5j9z000000000021" as CustomFieldId;
    const cfB = "cfd_01hqw4k0g5j9z000000000022" as CustomFieldId;

    const defs = [
      {
        id: cfA,
        workspaceId: wsId,
        projectId: prjId,
        name: "RemoteField",
        description: null,
        fieldType: "text",
        required: false,
        options: [],
        position: 0,
        version: 1,
        deletedAt: null,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
      {
        id: cfB,
        workspaceId: wsId,
        projectId: prjId,
        name: "LocalField",
        description: null,
        fieldType: "text",
        required: false,
        options: [],
        position: 1,
        version: 1,
        deletedAt: null,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
    ];

    const putPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/custom-fields") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: prjId, fields: defs }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/custom-fields") && init?.method === "PUT") {
        putPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            taskId,
            taskVersion: 3,
            customFields: { [cfA]: "Remote v2", [cfB]: "Local Dirty" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const baseTask: TaskDto = {
      id: taskId,
      version: 1,
      workspaceId: wsId,
      projectId: prjId,
      effectiveProjectId: prjId,
      parentTaskId: null,
      statusId: null,
      sectionId: null,
      issueKey: null,
      branchName: null,
      title: "Sample",
      description: "",
      assigneeId: null,
      createdBy: null,
      startOn: null,
      dueOn: null,
      completedAt: null,
      position: 0,
      sortOrder: "a0",
      taskKind: "task",
      progress: 0,
      cycleId: null,
      triageState: "none",
      triageSnoozedUntil: null,
      triageMergedIntoTaskId: null,
      customFields: { [cfA]: "Initial A", [cfB]: "Initial B" },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    const remoteTask: TaskDto = {
      ...baseTask,
      version: 2,
      customFields: { [cfA]: "Remote v2", [cfB]: "Initial B" },
      updatedAt: "2026-12-08T00:01:00.000Z",
    };

    const cleanState = applyTaskPaneRealtimeState(
      initialTaskPaneState(baseTask),
      { eventType: "task.custom_fields.updated", taskId, task: remoteTask },
      taskId,
    );
    expect(cleanState.baseVersion).toBe(2);
    expect(cleanState.task.customFields?.[cfA]).toBe("Remote v2");

    const dirtyState = applyTaskPaneRealtimeState(
      { ...initialTaskPaneState(baseTask), isDirty: true },
      { eventType: "task.custom_fields.updated", taskId, task: remoteTask },
      taskId,
    );
    expect(dirtyState.baseVersion).toBe(1);
    expect(dirtyState.remoteUpdate).toBe(true);

    let paneState = initialTaskPaneState(baseTask);
    const root = win.document.createElement("div") as unknown as HTMLElement;
    const slot = win.document.createElement("div");
    slot.setAttribute("data-task-pane-custom-fields", "true");
    root.appendChild(slot as unknown as Node);

    const host: TaskPaneSectionHost = {
      element: root,
      opts: {} as never,
      t: ((k: string) => k) as never,
      getProject: () =>
        ({
          id: prjId,
          workspaceId: wsId,
          name: "P1",
          visibility: "workspace",
          myRole: "admin",
          statuses: [],
        }) as unknown as ProjectDto,
      getState: () => paneState,
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isSaving: () => false,
      setError: () => undefined,
      setNotice: () => undefined,
      renderBanners: () => undefined,
      refreshTimeline: () => undefined,
      syncFromServer: async () => undefined,
    };

    const section = new TaskPaneCustomFieldsSection(host);
    await section.load();

    // Edit cfB locally (dirty) while cfA remains clean
    const inputB = root.querySelector<HTMLInputElement>(`[data-task-cf-input="${cfB}"]`)!;
    inputB.value = "Local Dirty";
    inputB.dispatchEvent(new win.Event("input") as unknown as Event);

    // An edit of the same field by another client requires an explicit choice.
    paneState = initialTaskPaneState({ ...remoteTask, customFields: { [cfB]: "Other tab" } });
    section.reconcileFromTask();
    expect(root.querySelector("[data-task-cf-conflict]")?.textContent).toContain("Other tab");
    expect(root.querySelector<HTMLButtonElement>("[data-task-cf-save]")?.disabled).toBe(true);
    expect(putPayloads).toHaveLength(0);
    root.querySelector<HTMLButtonElement>("[data-task-cf-keep]")!.click();
    expect(root.querySelector("[data-task-cf-conflict]")).toBeNull();

    // A later update to a different field can still be merged without losing the draft.
    const nextTask = { ...remoteTask, version: 3, customFields: { [cfA]: "Remote v2", [cfB]: "Other tab" } };
    paneState = applyTaskPaneRealtimeState(
      paneState,
      { eventType: "task.custom_fields.updated", taskId, task: nextTask },
      taskId,
    );
    section.reconcileFromTask();

    expect(
      root.querySelector<HTMLInputElement>(`[data-task-cf-input="${cfA}"]`)?.value,
    ).toBe("Remote v2");
    expect(
      root.querySelector<HTMLInputElement>(`[data-task-cf-input="${cfB}"]`)?.value,
    ).toBe("Local Dirty");

    root.querySelector<HTMLButtonElement>("[data-task-cf-save]")!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(putPayloads).toHaveLength(1);
    expect(putPayloads[0]?.expectedTaskVersion).toBe(3);
    expect(putPayloads[0]?.values).toEqual({ [cfB]: "Local Dirty" });
  });

  it("reconciles restored custom-field projection when definitions change without task version bump", async () => {
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", win.document);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("MutationObserver", win.MutationObserver);

    const wsId = "wks_01hqw4k0g5j9z000000000030" as WorkspaceId;
    const prjId = "prj_01hqw4k0g5j9z000000000030" as ProjectId;
    const stsId = "sts_01hqw4k0g5j9z000000000030" as StatusId;
    const usrId = "usr_01hqw4k0g5j9z000000000030" as UserId;
    const taskId = "tsk_01hqw4k0g5j9z000000000030" as TaskPublicId;
    const cfActive = "cfd_01hqw4k0g5j9z000000000031" as CustomFieldId;
    const cfRestored = "cfd_01hqw4k0g5j9z000000000032" as CustomFieldId;

    const project: ProjectDto = {
      id: prjId,
      workspaceId: wsId,
      kind: "general",
      visibility: "workspace",
      name: "P-Restore",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      archivedAt: null,
      deletedAt: null,
      version: 1,
      myRole: "admin",
      devSettings: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      statuses: [
        { id: stsId, projectId: prjId, name: "Todo", category: "todo", position: 0 },
      ],
    };

    const defActive: CustomFieldDefinitionDto = {
      id: cfActive,
      workspaceId: wsId,
      projectId: prjId,
      name: "ActiveNote",
      description: "",
      fieldType: "text",
      required: false,
      options: [],
      position: 0,
      version: 1,
      deletedAt: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    const defRestored: CustomFieldDefinitionDto = {
      id: cfRestored,
      workspaceId: wsId,
      projectId: prjId,
      name: "RestoredField",
      description: "",
      fieldType: "text",
      required: false,
      options: [],
      position: 1,
      version: 2,
      deletedAt: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:01:00.000Z",
    };

    let restored = false;
    const baseTask: TaskDto = {
      id: taskId,
      version: 1,
      workspaceId: wsId,
      projectId: prjId,
      effectiveProjectId: prjId,
      parentTaskId: null,
      statusId: stsId,
      sectionId: null,
      issueKey: null,
      branchName: null,
      title: "Task Restore CF",
      description: "",
      assigneeId: null,
      createdBy: usrId,
      startOn: null,
      dueOn: null,
      completedAt: null,
      position: 0,
      sortOrder: "a0",
      taskKind: "task",
      progress: 0,
      cycleId: null,
      triageState: "none",
      triageSnoozedUntil: null,
      triageMergedIntoTaskId: null,
      customFields: { [cfActive]: "ActiveVal" },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    const makeRestoredTask = (): TaskDto => ({
      ...baseTask,
      customFields: { [cfActive]: "ActiveVal", [cfRestored]: "Preserved History" },
    });

    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${taskId}`) {
          return jsonRes({
            contractVersion: 1,
            task: restored ? makeRestoredTask() : baseTask,
          });
        }
        if (url.pathname === `/api/v1/projects/${prjId}/custom-fields`) {
          return jsonRes({
            contractVersion: 1,
            projectId: prjId,
            fields: restored ? [defActive, defRestored] : [defActive],
          });
        }
        if (url.pathname === `/api/v1/projects/${prjId}/members`) {
          return jsonRes({ contractVersion: 1, members: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/attachments`) {
          return jsonRes({ contractVersion: 1, attachments: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/dependencies`) {
          return jsonRes({ contractVersion: 1, blockers: [], blocking: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/approvals`) {
          return jsonRes({ contractVersion: 1, approvals: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/due-change-requests`) {
          return jsonRes({ contractVersion: 1, items: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/recurrence`) {
          return jsonRes({ contractVersion: 1, recurrence: null });
        }
        if (url.pathname === `/api/v1/projects/${prjId}/tasks`) {
          return jsonRes({
            contractVersion: 1,
            tasks: [restored ? makeRestoredTask() : baseTask],
          });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/timeline`) {
          return jsonRes({
            contractVersion: 1,
            page: {
              scope: { tenantId: wsId, subject: { type: "task", id: taskId } },
              viewId: "v1",
              accessVersion: "v1:prj:admin:m:d0:0",
              entries: [],
              nextCursor: null,
              capabilities: { commentAudiences: ["participants"], maxCommentBytes: 16384 },
            },
          });
        }
        return jsonRes({}, 404);
      }),
    );

    const pane = new TaskPaneController({
      taskId,
      project,
      projects: [project],
      i18n: createI18n(),
      canWrite: true,
      currentUserId: usrId,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(
      pane.element as unknown as Node,
    );

    await vi.waitFor(() => {
      expect(
        pane.element.querySelector<HTMLInputElement>(
          `[data-task-cf-input="${cfActive}"]`,
        )?.value,
      ).toBe("ActiveVal");
    });

    // User has a dirty local edit on cfActive while admin restores cfRestored
    const activeInput = pane.element.querySelector<HTMLInputElement>(
      `[data-task-cf-input="${cfActive}"]`,
    )!;
    activeInput.value = "Local Dirty Active";
    activeInput.dispatchEvent(new win.Event("input") as unknown as Event);

    restored = true;
    pane.handleRealtimeEvent({
      eventType: "project.custom_field.restored",
      workspaceId: wsId,
      projectId: prjId,
      entityId: cfRestored,
      seq: 2,
      occurredAt: "2026-12-08T00:01:00.000Z",
    } as never);

    await vi.waitFor(() => {
      expect(
        pane.element.querySelector<HTMLInputElement>(
          `[data-task-cf-input="${cfRestored}"]`,
        )?.value,
      ).toBe("Preserved History");
    });
    expect(
      pane.element.querySelector<HTMLInputElement>(
        `[data-task-cf-input="${cfActive}"]`,
      )?.value,
    ).toBe("Local Dirty Active");

    // Reconcile via reconcileTask when version & updatedAt are unchanged but customFields projection changed
    const alteredProjection: TaskDto = {
      ...baseTask,
      customFields: { [cfActive]: "ActiveVal", [cfRestored]: "List Snapshot Update" },
    };
    pane.reconcileTask(alteredProjection, [alteredProjection]);
    expect(
      pane.element.querySelector<HTMLInputElement>(
        `[data-task-cf-input="${cfRestored}"]`,
      )?.value,
    ).toBe("List Snapshot Update");
    expect(
      pane.element.querySelector<HTMLInputElement>(
        `[data-task-cf-input="${cfActive}"]`,
      )?.value,
    ).toBe("Local Dirty Active");

    pane.destroy();
  });

  it("reconciles custom-field saves cleanly while preserving unsaved core property drafts", async () => {
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", win.document);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("MutationObserver", win.MutationObserver);

    const wsId = "wks_01hqw4k0g5j9z000000000040" as WorkspaceId;
    const prjId = "prj_01hqw4k0g5j9z000000000040" as ProjectId;
    const stsId = "sts_01hqw4k0g5j9z000000000040" as StatusId;
    const usrId = "usr_01hqw4k0g5j9z000000000040" as UserId;
    const taskId = "tsk_01hqw4k0g5j9z000000000040" as TaskPublicId;
    const cfId = "cfd_01hqw4k0g5j9z000000000041" as CustomFieldId;

    const project: ProjectDto = {
      id: prjId,
      workspaceId: wsId,
      kind: "general",
      visibility: "workspace",
      name: "P-DirtyCore",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      archivedAt: null,
      deletedAt: null,
      version: 1,
      myRole: "admin",
      devSettings: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      statuses: [
        { id: stsId, projectId: prjId, name: "Todo", category: "todo", position: 0 },
      ],
    };

    const cfDef: CustomFieldDefinitionDto = {
      id: cfId,
      workspaceId: wsId,
      projectId: prjId,
      name: "Notes",
      description: "",
      fieldType: "text",
      required: false,
      options: [],
      position: 0,
      version: 1,
      deletedAt: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    let currentTask: TaskDto = {
      id: taskId,
      version: 1,
      workspaceId: wsId,
      projectId: prjId,
      effectiveProjectId: prjId,
      parentTaskId: null,
      statusId: stsId,
      sectionId: null,
      issueKey: null,
      branchName: null,
      title: "Original Title",
      description: "",
      assigneeId: null,
      createdBy: usrId,
      startOn: null,
      dueOn: null,
      completedAt: null,
      position: 0,
      sortOrder: "a0",
      taskKind: "task",
      progress: 0,
      cycleId: null,
      triageState: "none",
      triageSnoozedUntil: null,
      triageMergedIntoTaskId: null,
      customFields: { [cfId]: "Old Note" },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    const patchPayloads: Array<Record<string, unknown>> = [];
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${taskId}` && (!init?.method || init.method === "GET")) {
          return jsonRes({ contractVersion: 1, task: currentTask });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}` && init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchPayloads.push(body);
          currentTask = {
            ...currentTask,
            version: Number(body.expectedVersion) + 1,
            title: String(body.title ?? currentTask.title),
            updatedAt: "2026-12-08T00:02:00.000Z",
          };
          return jsonRes({ contractVersion: 1, task: currentTask });
        }
        if (url.pathname === `/api/v1/projects/${prjId}/custom-fields`) {
          return jsonRes({ contractVersion: 1, projectId: prjId, fields: [cfDef] });
        }
        if (
          url.pathname === `/api/v1/tasks/${taskId}/custom-fields` &&
          init?.method === "PUT"
        ) {
          currentTask = {
            ...currentTask,
            version: 2,
            customFields: { [cfId]: "Saved New Note" },
            updatedAt: "2026-12-08T00:01:00.000Z",
          };
          return jsonRes({
            contractVersion: 1,
            taskId,
            taskVersion: 2,
            customFields: { [cfId]: "Saved New Note" },
          });
        }
        if (url.pathname === `/api/v1/projects/${prjId}/members`) {
          return jsonRes({ contractVersion: 1, members: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/attachments`) {
          return jsonRes({ contractVersion: 1, attachments: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/dependencies`) {
          return jsonRes({ contractVersion: 1, blockers: [], blocking: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/approvals`) {
          return jsonRes({ contractVersion: 1, approvals: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/due-change-requests`) {
          return jsonRes({ contractVersion: 1, items: [] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/recurrence`) {
          return jsonRes({ contractVersion: 1, recurrence: null });
        }
        if (url.pathname === `/api/v1/projects/${prjId}/tasks`) {
          return jsonRes({ contractVersion: 1, tasks: [currentTask] });
        }
        if (url.pathname === `/api/v1/tasks/${taskId}/timeline`) {
          return jsonRes({
            contractVersion: 1,
            page: {
              scope: { tenantId: wsId, subject: { type: "task", id: taskId } },
              viewId: "v1",
              accessVersion: "v1:prj:admin:m:d0:0",
              entries: [],
              nextCursor: null,
              capabilities: { commentAudiences: ["participants"], maxCommentBytes: 16384 },
            },
          });
        }
        return jsonRes({}, 404);
      }),
    );

    const pane = new TaskPaneController({
      taskId,
      project,
      projects: [project],
      i18n: createI18n(),
      canWrite: true,
      currentUserId: usrId,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(
      pane.element as unknown as Node,
    );

    await vi.waitFor(() => {
      expect(
        pane.element.querySelector<HTMLInputElement>(`[data-task-cf-input="${cfId}"]`)
          ?.value,
      ).toBe("Old Note");
    });

    // 1. Edit core title (making draftDirty === true)
    const titleInput = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-title]",
    )!;
    titleInput.value = "Unsaved Core Title";
    titleInput.dispatchEvent(new win.Event("input") as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(true);

    // 2. Edit custom field and click Save Custom Fields
    const cfInput = pane.element.querySelector<HTMLInputElement>(
      `[data-task-cf-input="${cfId}"]`,
    )!;
    cfInput.value = "Saved New Note";
    cfInput.dispatchEvent(new win.Event("input") as unknown as Event);
    pane.element.querySelector<HTMLButtonElement>("[data-task-cf-save]")!.click();

    await vi.waitFor(() => {
      expect(currentTask.version).toBe(2);
      expect(pane.element.querySelector("[data-task-cf-save]")).not.toBeNull();
    });

    // Saved custom field keeps new value AND core draft stays intact without remote-update banner
    expect(
      pane.element.querySelector<HTMLInputElement>(`[data-task-cf-input="${cfId}"]`)
        ?.value,
    ).toBe("Saved New Note");
    expect(
      pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
    ).toBe("Unsaved Core Title");
    expect(pane.element.querySelector("[data-task-pane-remote-update]")).toBeNull();

    // 3. Echoed SSE task.custom_fields.updated at v2 must not raise a remote-update banner
    pane.handleRealtimeEvent({
      eventType: "task.custom_fields.updated",
      workspaceId: wsId,
      projectId: prjId,
      taskId,
      task: currentTask,
      seq: 2,
      occurredAt: "2026-12-08T00:01:00.000Z",
    } as never);
    expect(pane.element.querySelector("[data-task-pane-remote-update]")).toBeNull();

    // 4. Subsequent Save on core title uses updated expectedVersion: 2 (no 409 conflict!)
    pane.element
      .querySelector<HTMLButtonElement>("[data-task-pane-save]")!
      .click();
    await vi.waitFor(() => {
      expect(patchPayloads).toHaveLength(1);
    });
    expect(patchPayloads[0]?.expectedVersion).toBe(2);
    expect(patchPayloads[0]?.title).toBe("Unsaved Core Title");

    pane.destroy();
  });
});

it("preserves explicit empty and ordered field columns and rejects malformed shared layouts", () => {
  const col = { id: "cfd_01hqw4k0g5j9z0000000000001", width: 96 };
  const other = { id: "cfd_01hqw4k0g5j9z0000000000002", width: 480 };
  for (const customColumns of [[], [other, col]]) {
    expect(sanitizeProjectViewLayout({ customColumns })).toEqual({ customColumns });
  }
  for (const customColumns of [null, [col, col], [{ ...col, id: "other" }],
    [{ ...col, label: "x" }], [{ ...col, width: 95 }], [{ ...col, width: 481 }]]) {
    expect(sanitizeProjectViewLayout({ customColumns })).toBeNull();
  }
});

describe("Phase 19 list columns", () => {
  const id = "cfd_01hqw4k0g5j9z0000000000001" as CustomFieldId;
  it("accepts only bounded integer widths and valid slots, even in old views", () => {
    const customColumns = [{ id, width: 110, slot: 7 }];
    const valid = { columnWidths: { title: 220, issueKey: 400, progress: 88 }, customColumns };
    expect(sanitizeProjectViewLayout(valid)).toEqual(valid);
    for (const columnWidths of [null, [], { foo: 100 }, { title: 219 }, { issueKey: 401 },
      { progress: 91.5 }, { status: "132" }, { startOn: Infinity }]) {
      expect(sanitizeProjectViewLayout({ columnWidths })).toBeNull();
    }
    for (const slot of [-1, 8, 1.1, "0", null]) {
      expect(sanitizeProjectViewLayout({ customColumns: [{ id, slot, width: 128 }] })).toBeNull();
    }
    expect(sanitizeProjectViewLayout({ ...valid, hiddenCustomIds: [id] })).toBeNull();
  });
  it("repairs old personal arrays without overriding grouping or changing shared defaults", () => {
    const col = { id, width: 209 };
    expect(readPersonal(JSON.stringify([col, col, { id, width: 3 }, {}]))).toEqual({ customColumns: [col] });
    expect(readPersonal("[]")).toEqual({ customColumns: [] });
    expect(readPersonal("broken")).toBeNull();
    expect(readPersonal(JSON.stringify({ groupBy: "status", customColumns: [col] }))).toEqual({ customColumns: [col] });
  });
  it("round trips 50 mixed fields within the view limit, including hidden built-ins and equal slots", () => {
    const opts = { project: { kind: "development" }, i18n: { t: (key: string) => key }, tasks: [] } as unknown as TaskListViewOptions;
    const fields = Array.from({ length: 50 }, (_, i) => ({
      id: id.slice(0, -2) + String(i).padStart(2, "0"), name: "Price", fieldType: "number",
    } as CustomFieldDefinitionDto));
    const cols = listColumns(opts, fields, { hiddenColumns: ["assignee"] });
    const moved = insertColumn(cols, cols.at(-1)!, cols[1]!, false);
    expect(insertColumn(moved, moved[0]!, moved[2]!, true)).toBe(moved);
    expect(moved[1]?.id).toBe(fields.at(-1)?.id);
    for (const col of moved) { col.visible = col.id !== "assignee"; col.width = col.max; }
    const saved = sharedColumns(snapshot(moved, false));
    expect(saved.customColumns).toHaveLength(50);
    expect(saved.customColumns![0]?.slot).toBe(0);
    expect(saved.hiddenColumns).toEqual(["assignee"]);
    expect(JSON.stringify(saved).length).toBeLessThanOrEqual(4096);
    expect(sanitizeProjectViewLayout(saved)).toEqual(saved);
    expect(listColumns(opts, fields, saved)).toEqual(moved);
    moved[1]!.visible = false;
    const privateLayout = snapshot(moved, false);
    expect(listColumns(opts, fields, privateLayout)).toEqual(moved);
    expect(sharedColumns(privateLayout).customColumns).toHaveLength(49);
  });
});
