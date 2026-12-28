import { boardCards } from "../../apps/web/src/task-board/model.js";
import { indexScope, resolveRowDrop } from "../../apps/web/src/task-list/row-moves.js";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  ProjectViewTabDto,
  TaskDto,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectViewTabId,
  SectionId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { shellJaMessages } from "../../apps/web/src/i18n/shell-ja.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { viewsJaMessages } from "../../apps/web/src/i18n/views-ja.js";
import { ShellWorkspaceRuntime } from "../../apps/web/src/shell-workspace.js";
import { renderBoardView } from "../../apps/web/src/task-board.js";
import { renderTaskListView } from "../../apps/web/src/task-list.js";
import {
  handleWorkspaceKeydown,
  type WorkspaceShortcutContext,
} from "../../apps/web/src/workspace/shortcuts.js";
import {
  computeListDropNeighbors,
  computeSectionReorderNeighbors,
  groupTasksForView,
  normalizeViewLayout,
  resolveWorkspaceTodayIso,
  sortTasksForView,
} from "../../apps/web/src/workspace/task-view-model.js";

const WS_ID = "wks_00000000000000000000000001" as WorkspaceId;
const PRJ_ID = "prj_00000000000000000000000001" as ProjectId;
const STS_TODO = "sts_00000000000000000000000001" as StatusId;
const STS_DONE = "sts_00000000000000000000000002" as StatusId;
const SEC_1 = "sec_00000000000000000000000001" as SectionId;
const SEC_2 = "sec_00000000000000000000000002" as SectionId;
const USR_1 = "usr_00000000000000000000000001" as UserId;
const USR_2 = "usr_00000000000000000000000002" as UserId;

function makeProject(myRole: ProjectDto["myRole"] = "member"): ProjectDto {
  return {
    id: PRJ_ID,
    workspaceId: WS_ID,
    kind: "general",
    visibility: "workspace",
    name: "Inbox Redesign",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    statuses: [
      { id: STS_TODO, projectId: PRJ_ID, name: "Todo", category: "todo", position: 10 },
      { id: STS_DONE, projectId: PRJ_ID, name: "Done", category: "done", position: 20 },
    ],
    devSettings: null,
    myRole,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeSections(): ProjectSectionDto[] {
  return [
    {
      id: SEC_1,
      workspaceId: WS_ID,
      projectId: PRJ_ID,
      name: "Backlog",
      sortOrder: "a0",
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: SEC_2,
      workspaceId: WS_ID,
      projectId: PRJ_ID,
      name: "In Flight",
      sortOrder: "a1",
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
}

function makeTask(overrides: Partial<TaskDto> & { id: string; title: string }): TaskDto {
  return {
    workspaceId: WS_ID,
    projectId: PRJ_ID,
    effectiveProjectId: PRJ_ID,
    parentTaskId: null,
    statusId: STS_TODO,
    sectionId: SEC_1,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    issueKey: null,
    branchName: null,
    description: "",
    assigneeId: USR_1,
    assigneeDisplayName: "Alice",
    createdBy: USR_1,
    startOn: null,
    dueOn: null,
    completedAt: null,
    position: 10,
    sortOrder: "a0",
    taskKind: "task",
    progress: 0,
    approvalStatus: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
    id: overrides.id as TaskPublicId,
  };
}

function makeI18n(locale: "en" | "ja" = "en") {
  return createI18n({
    locale,
    catalogs: {
      en: { ...shellEnMessages, ...viewsEnMessages },
      ja: { ...shellJaMessages, ...viewsJaMessages },
    },
  });
}

function setupDom() {
  const win = new Window({ url: "http://127.0.0.1/" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  return win;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Board filtered cards", () => {
  const root = makeTask({ id: "tsk_00000000000000000000000001", title: "Root" });
  const child = makeTask({ id: "tsk_00000000000000000000000002", title: "Child", parentTaskId: root.id });
  const last = makeTask({ id: "tsk_00000000000000000000000003", title: "Last", parentTaskId: child.id });

  it("shows a matching descendant under its root without exposing intermediate cards", () => {
    const result = boardCards([last], [root, child], true);
    expect(result.boardTasks).toEqual([root]);
    expect(result.children.get(root.id)).toEqual([last]);
  });

  it("keeps a match visible when the root is inaccessible", () => {
    expect(boardCards([last], [child], true).boardTasks).toEqual([last]);
    expect(boardCards([last], [child], false).boardTasks).toEqual([]);
  });
});

describe("List row drop placement", () => {
  const root = makeTask({ id: "tsk_00000000000000000000000001", title: "Root" });
  const child = makeTask({ id: "tsk_00000000000000000000000002", title: "Child", parentTaskId: root.id });
  const last = makeTask({ id: "tsk_00000000000000000000000003", title: "Last", parentTaskId: child.id });
  const next = makeTask({ id: "tsk_00000000000000000000000004", title: "Next" });
  const source = makeTask({ id: "tsk_00000000000000000000000005", title: "Source", sectionId: SEC_2 });
  const items = [root, child, last, next];
  const scope = indexScope(items);
  const tasks = new Map(items.map(task => [task.id, task]));
  const ends = new Map([[root.id, last.id]]);
  const group = { sectionId: SEC_1 };

  it("places a root after the whole target tree and uses root siblings for persistence", () => {
    expect(resolveRowDrop(source, child, "before", scope, { groupBy: "section", subGroupBy: "none" }, group, tasks, ends))
      .toEqual({
        markerId: last.id, edge: "after",
        update: { sectionId: SEC_1, beforeTaskId: root.id, afterTaskId: next.id },
      });
  });

  it("rejects drops on one's own subtree, across parents, and outside the active subgroup", () => {
    expect(resolveRowDrop(root, last, "after", scope, { groupBy: "section", subGroupBy: "none" }, group, tasks, ends)).toBeNull();
    expect(resolveRowDrop(child, next, "after", scope, { groupBy: "section", subGroupBy: "none" }, group, tasks, ends)).toBeNull();
    expect(resolveRowDrop(source, root, "after", scope, { groupBy: "section", subGroupBy: "assignee" },
      group, tasks, ends)).toBeNull();
  });
});

describe("Stage 4.5 PR 31: task-view-model", () => {
  it("normalizes view layouts and sorts/groups tasks across all axes", () => {
    const project = makeProject();
    const sections = makeSections();
    const i18n = makeI18n("en");
    const t1 = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Zeta",
      sectionId: SEC_1,
      statusId: STS_TODO,
      assigneeId: USR_2,
      assigneeDisplayName: "Bob",
      dueOn: "2026-12-10",
      sortOrder: "a0",
    });
    const t2 = makeTask({
      id: "tsk_00000000000000000000000002",
      title: "Alpha",
      sectionId: SEC_2,
      statusId: STS_DONE,
      assigneeId: null,
      assigneeDisplayName: null,
      dueOn: "2026-12-07",
      sortOrder: "a1",
    });

    expect(normalizeViewLayout(undefined, "section").groupBy).toBe("section");
    expect(
      sortTasksForView([t1, t2], project, "title", "asc").map((t) => t.title),
    ).toEqual(["Alpha", "Zeta"]);
    expect(
      sortTasksForView([t1, t2], project, "due", "asc").map((t) => t.id),
    ).toEqual([t2.id, t1.id]);

    expect(
      groupTasksForView([t1, t2], project, sections, normalizeViewLayout({ groupBy: "section" }), i18n)
        .map((g) => [g.key, g.tasks.length]),
    ).toEqual([
      [SEC_1, 1],
      [SEC_2, 1],
      ["none", 0],
    ]);

    expect(
      groupTasksForView([t1, t2], project, sections, normalizeViewLayout({ groupBy: "status" }), i18n)
        .map((g) => [g.key, g.tasks.length]),
    ).toEqual([
      [STS_TODO, 1],
      [STS_DONE, 1],
    ]);

    expect(
      groupTasksForView([t1, t2], project, sections, normalizeViewLayout({ groupBy: "assignee" }), i18n)
        .map((g) => g.label),
    ).toContain("Bob");

    expect(
      groupTasksForView(
        [t1, t2],
        project,
        sections,
        normalizeViewLayout({ groupBy: "due", showEmptyGroups: false }),
        i18n,
        "2026-12-07",
      ).map((g) => [g.key, g.tasks.length]),
    ).toEqual([
      ["today", 1],
      ["next_7_days", 1],
    ]);

    // An open Done task and a completed To Do task belong in opposite columns.
    expect(
      groupTasksForView(
        [{ ...t1, completedAt: "2026-12-07T00:00:00.000Z" }, t2],
        project, sections, normalizeViewLayout({ groupBy: "completion" }), i18n,
      ).map(group => [group.key, group.tasks.map(task => task.id)]),
    ).toEqual([["incomplete", [t2.id]], ["completed", [t1.id]]]);

    expect(
      groupTasksForView([t1, t2], project, sections, normalizeViewLayout({ groupBy: "none" }), i18n)
        .map((g) => g.tasks.length),
    ).toEqual([2]);

    expect(
      computeListDropNeighbors([t1, t2], t2.id, t1.id, "before"),
    ).toEqual({ beforeTaskId: null, afterTaskId: t1.id });
    expect(computeSectionReorderNeighbors(sections, SEC_2, "up")).toEqual({
      beforeSectionId: null,
      afterSectionId: SEC_1,
      expectedAfterVersion: 1,
    });
  });
});

describe("Stage 4.5 PR 31: renderTaskListView & renderBoardView", () => {
  it("preserves exact rest-state title and assignee text while supporting sections, inline edits, subtasks, D&D, and bulk actions", async () => {
    const win = setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    const parent = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "General task alpha",
      sectionId: SEC_1,
      assigneeId: USR_1,
      assigneeDisplayName: "Alice",
      sortOrder: "a0",
    });
    const second = makeTask({
      id: "tsk_00000000000000000000000002",
      title: "General task beta",
      sectionId: SEC_2,
      assigneeId: null,
      assigneeDisplayName: null,
      sortOrder: "a1",
    });
    const subtask = makeTask({
      id: "tsk_00000000000000000000000003",
      title: "Child item",
      parentTaskId: parent.id,
      sectionId: SEC_1,
      sortOrder: "a2",
    });

    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        requests.push({ url, method, body });
        if (url.includes("/members")) {
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              projectId: PRJ_ID,
              members: [
                {
                  userId: USR_1,
                  displayName: "Alice",
                  email: "alice@example.com",
                  projectRole: "member",
                  workspaceRole: "member",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/tasks/bulk")) {
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              tasks: [{ ...parent, sectionId: SEC_2, version: 2 }],
              deletedTaskIds: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/reorder")) {
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              task: { ...parent, sectionId: SEC_2, version: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/sections") && method === "POST") {
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              section: {
                id: "sec_00000000000000000000000003",
                workspaceId: WS_ID,
                projectId: PRJ_ID,
                name: "Review",
                sortOrder: "a2",
                version: 1,
                createdBy: USR_1,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes(`/tasks/${parent.id}`) && method === "PATCH") {
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              task: { ...parent, completedAt: "2026-12-07T00:00:00.000Z", version: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, task: subtask }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const onRefresh = vi.fn();
    const mount = document.createElement("div");
    document.body.appendChild(mount);

    const view = renderTaskListView({
      project,
      tasks: [parent, second, subtask],
      sections,
      i18n: makeI18n("en"),
      draftTitle: "",
      draftStatusId: STS_TODO,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      selectedTaskId: null,
      onRefresh,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
    });
    mount.replaceChildren(view);

    // Contract check: [data-task-row] th text & [data-task-assignee] text are clean at rest
    expect(
      mount.querySelector(`[data-task-row="${parent.id}"] th`)?.textContent?.trim(),
    ).toBe("General task alpha");
    expect(
      mount.querySelector(`[data-task-row="${parent.id}"] [data-task-assignee]`)?.textContent?.trim(),
    ).toBe("Alice");
    expect(
      mount.querySelector(`[data-task-row="${second.id}"] [data-task-assignee]`)?.textContent?.trim(),
    ).toBe("—");
    expect(mount.querySelectorAll("[data-section-header]").length).toBe(3);

    // Inline completion toggle sends PATCH
    const completeBtn = mount.querySelector<HTMLButtonElement>(
      `[data-task-complete-toggle="${parent.id}"]`,
    );
    completeBtn?.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(
      requests.some(
        (r) => r.method === "PATCH" && r.url.endsWith(`/tasks/${parent.id}`),
      ),
    ).toBe(true);

    expect(mount.querySelector("[data-task-select], [data-task-select-all]")).toBeNull();
    mount.querySelector<HTMLElement>(`[data-list-gutter="${parent.id}"]`)!.click();
    expect(mount.querySelector("[data-bulk-bar]")).not.toBeNull();

    const bulkComplete = mount.querySelector<HTMLButtonElement>("[data-bulk-complete]");
    bulkComplete?.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(
      requests.some((r) => r.method === "POST" && r.url.endsWith("/tasks/bulk")),
    ).toBe(true);

    // Row drag/drop across section groups calls atomic reorder with target sectionId
    const srcRow = mount.querySelector<HTMLElement>(`[data-task-row="${parent.id}"]`);
    const dstSection = mount.querySelector<HTMLElement>(`[data-section-header="${SEC_2}"]`);
    expect(srcRow?.getAttribute("draggable")).toBe("true");
    srcRow?.dispatchEvent(new Event("dragstart", { bubbles: true }));
    dstSection?.dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true }));
    dstSection?.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    const reorderCall = requests.find(
      (r) => r.method === "POST" && r.url.endsWith(`/tasks/${parent.id}/reorder`),
    );
    expect(reorderCall?.body).toMatchObject({ sectionId: SEC_2 });

    // Viewer UI-01 authority clearing: re-rendering as viewer hides write controls & clears bulk selection
    const viewerView = renderTaskListView({
      project: makeProject("viewer"),
      tasks: [parent, second],
      sections,
      i18n: makeI18n("en"),
      draftTitle: "",
      draftStatusId: STS_TODO,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      selectedTaskId: null,
      onRefresh,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
    });
    expect(viewerView.querySelector("[data-bulk-bar]")).toBeNull();
    expect(viewerView.querySelector("[data-task-select]")).toBeNull();
    expect(viewerView.querySelector("[data-add-section-btn]")).toBeNull();
    expect(viewerView.querySelector("[data-readonly-notice]")).not.toBeNull();

    // Row click on status cell text opens task immediately with exact textContent,
    // while clicking the inline edit button opens the select without navigating;
    // inline subtask preserves parent sectionId; onVisibleTaskIdsChange tracks displayed order.
    const onSelectTask = vi.fn();
    let latestVisible: TaskPublicId[] = [];
    requests.length = 0;
    const view2 = renderTaskListView({
      project,
      tasks: [parent, second, subtask],
      sections,
      i18n: makeI18n("en"),
      draftTitle: "",
      draftStatusId: STS_TODO,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      selectedTaskId: null,
      onVisibleTaskIdsChange: (ids) => {
        latestVisible = ids;
      },
      onSelectTask,
      onRefresh,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
    });
    mount.replaceChildren(view2);
    expect(latestVisible).toEqual([parent.id, subtask.id, second.id]);

    const statusCell = mount.querySelector<HTMLElement>(
      `[data-task-row="${parent.id}"] [data-task-status]`,
    );
    expect(statusCell?.textContent?.trim()).toBe("Todo");
    statusCell?.click();
    expect(onSelectTask).not.toHaveBeenCalled();
    expect(mount.querySelector(`[data-inline-status-select="${parent.id}"]`)).not.toBeNull();

    // Collapsing parent omits subtask from onVisibleTaskIdsChange
    mount
      .querySelector<HTMLButtonElement>(`[data-subtask-toggle="${parent.id}"]`)
      ?.click();
    expect(latestVisible).toEqual([parent.id, second.id]);

    const subAddBtn = mount.querySelector<HTMLButtonElement>(
      `[data-inline-add-subtask="${parent.id}"]`,
    );
    subAddBtn?.click();
    const subInput = mount.querySelector<HTMLInputElement>(
      `[data-inline-subtask-input="${parent.id}"]`,
    );
    subInput!.value = "Nested in backlog";
    mount
      .querySelector<HTMLFormElement>(`[data-inline-subtask-form="${parent.id}"]`)
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    const subCreateCall = requests.find(
      (r) => r.method === "POST" && r.url.endsWith(`/projects/${PRJ_ID}/tasks`),
    );
    expect(subCreateCall?.body).toMatchObject({
      parentTaskId: parent.id,
      sectionId: SEC_1,
    });
  });

  it("skips cascade-deleted descendants across >100 bulk delete batches and uses workspace dates", async () => {
    const win = setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    // Create 102 tasks where the 1st is parent and 102nd has parentTaskId = task-1 (different parent not covered? NO: create parent p and an unrelated grandchild/descendant returned via deletedDescendantIds)
    const manyTasks: TaskDto[] = [];
    for (let i = 1; i <= 102; i += 1) {
      const id = `tsk_${String(i).padStart(26, "0")}` as TaskPublicId;
      manyTasks.push(
        makeTask({
          id,
          title: `Task ${i}`,
          version: i + 1,
          sortOrder: `a${String(i).padStart(3, "0")}`,
          dueOn: i === 1 ? resolveWorkspaceTodayIso("Asia/Tokyo") : null,
        }),
      );
    }
    const lastId = manyTasks[101]!.id;
    const bulkBatches: string[][] = [];
    const sentVersions: Record<string, number>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.action === "delete") {
          bulkBatches.push(body.taskIds as string[]);
          sentVersions.push(body.expectedVersions);
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              operationId: "bop_1",
              projectId: PRJ_ID,
              action: "delete",
              affectedCount: body.taskIds.length + 1,
              deletedTaskIds: body.taskIds,
              deletedDescendantIds: [lastId],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: PRJ_ID, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: manyTasks,
        sections,
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );
    mount.querySelector<HTMLElement>("[data-list-gutter]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-bulk-select-all]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-allow-batches]")?.click();
    mount.querySelector<HTMLButtonElement>("[data-bulk-delete]")?.click();
    mount.querySelector<HTMLButtonElement>("[data-bulk-delete]")?.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(bulkBatches.length).toBe(2);
    expect(bulkBatches[0]!.length).toBe(100);
    // 102nd task was returned in deletedDescendantIds of batch 1, so batch 2 only deletes task 101
    expect(bulkBatches[1]).toEqual([manyTasks[100]!.id]);
    expect(sentVersions).toEqual(bulkBatches.map(ids =>
      Object.fromEntries(manyTasks.filter(task => ids.includes(task.id)).map(task => [task.id, task.version])),
    ));
    expect(win.document.body).not.toBeNull();
  });

  it("refreshes committed bulk batches when a subsequent >100 batch fails and keeps failed selection", async () => {
    setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    const manyTasks: TaskDto[] = [];
    for (let i = 1; i <= 101; i += 1) {
      const id = `tsk_${String(i).padStart(26, "0")}` as TaskPublicId;
      manyTasks.push(
        makeTask({
          id,
          title: `Batch Task ${i}`,
          sortOrder: `a${String(i).padStart(3, "0")}`,
          sectionId: SEC_1,
        }),
      );
    }
    let batchCall = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.action === "setStatus") {
          batchCall += 1;
          if (batchCall === 1) {
            return new Response(
              JSON.stringify({
                contractVersion: 1,
                operationId: "bop_partial_1",
                projectId: PRJ_ID,
                action: "setStatus",
                affectedCount: body.taskIds.length,
                tasks: [],
                deletedTaskIds: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL_ERROR", message: "Partial batch failed" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: PRJ_ID, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const onRefresh = vi.fn();
    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: manyTasks,
        sections,
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh,
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );

    mount.querySelector<HTMLElement>("[data-list-gutter]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-bulk-select-all]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-allow-batches]")?.click();

    const statusSelect = mount.querySelector<HTMLSelectElement>("[data-bulk-status]");
    statusSelect!.value = "none";
    statusSelect!.dispatchEvent(new Event("change", { bubbles: true }));

    await new Promise((r) => setTimeout(r, 20));
    expect(batchCall).toBe(2);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(mount.querySelector("[data-list-mutation-error]")).not.toBeNull();
    expect(
      mount.querySelector<HTMLInputElement>(
        `[data-task-row="${manyTasks[0]!.id}"]`,
      )?.classList.contains("is-selected"),
    ).toBe(false);
    expect(
      mount.querySelector<HTMLInputElement>(
        `[data-task-row="${manyTasks[100]!.id}"]`,
      )?.classList.contains("is-selected"),
    ).toBe(true);
  });

  it("advances task expectedVersion from chunk 1 when >100 bulk action precedes a queued inline edit", async () => {
    setupDom();
    const freshPrjId = "prj_00000000000000000000000077" as ProjectId;
    const project: ProjectDto = {
      ...makeProject("member"),
      id: freshPrjId,
      statuses: [
        { id: STS_TODO, projectId: freshPrjId, name: "Todo", category: "todo", position: 10 },
        { id: STS_DONE, projectId: freshPrjId, name: "Done", category: "done", position: 20 },
      ],
    };
    const manyTasks: TaskDto[] = [];
    for (let i = 1; i <= 101; i += 1) {
      manyTasks.push(
        makeTask({
          id: `tsk_${String(i).padStart(26, "0")}`,
          projectId: freshPrjId,
          effectiveProjectId: freshPrjId,
          title: `Chunk Version Task ${i}`,
          sortOrder: `a${String(i).padStart(3, "0")}`,
          version: 1,
        }),
      );
    }

    let bulkBatch = 0;
    const queuedPatchVersions: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.action === "setStatus") {
          bulkBatch += 1;
          if (bulkBatch === 1) {
            return new Response(
              JSON.stringify({
                contractVersion: 1,
                operationId: "bop_chunk_ver_1",
                projectId: freshPrjId,
                action: "setStatus",
                affectedCount: body.taskIds.length,
                tasks: [{ ...manyTasks[0]!, statusId: null, version: 2 }],
                deletedTaskIds: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL_ERROR", message: "Batch 2 failed" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "PATCH" && url.includes(`/tasks/${manyTasks[0]!.id}`)) {
          queuedPatchVersions.push(body.expectedVersion as number);
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              task: { ...manyTasks[0]!, completedAt: "2026-12-06T00:00:00.000Z", version: 3 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: freshPrjId, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: manyTasks,
        sections: [],
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );

    mount.querySelector<HTMLElement>("[data-list-gutter]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-bulk-select-all]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-allow-batches]")?.click();

    const statusSelect = mount.querySelector<HTMLSelectElement>("[data-bulk-status]");
    statusSelect!.value = "none";
    statusSelect!.dispatchEvent(new Event("change", { bubbles: true }));

    // Queue follow-up click on task 1 before bulk action settles
    mount
      .querySelector<HTMLButtonElement>(`[data-task-complete-toggle="${manyTasks[0]!.id}"]`)
      ?.click();

    await new Promise((r) => setTimeout(r, 25));
    expect(bulkBatch).toBe(2);
    expect(queuedPatchVersions).toEqual([2]);
  });

  it("retains inline title drafts across unrelated list rerenders and failed saves", async () => {
    const win = setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    const t1 = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Original title",
      sectionId: SEC_1,
      sortOrder: "a0",
    });
    const t2 = makeTask({
      id: "tsk_00000000000000000000000002",
      title: "Other task",
      sectionId: SEC_1,
      sortOrder: "a1",
    });

    let patchShouldFail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes(`/tasks/${t1.id}`)) {
          if (patchShouldFail) {
            return new Response(
              JSON.stringify({
                error: { code: "INTERNAL_ERROR", message: "Save failed" },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              task: { ...t1, title: body.title, version: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: PRJ_ID, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const onRefresh = vi.fn();
    const renderWith = (tasksList: TaskDto[]) =>
      renderTaskListView({
        project,
        tasks: tasksList,
        sections,
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh,
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      });

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(renderWith([t1, t2]));

    mount.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${t1.id}"]`)?.dispatchEvent(
      new win.MouseEvent("dblclick", { bubbles: true }) as unknown as MouseEvent,
    );
    const inputBefore = mount.querySelector<HTMLInputElement>(
      `[data-inline-title-input="${t1.id}"]`,
    );
    expect(inputBefore).not.toBeNull();
    inputBefore!.value = "Draft title in progress";
    inputBefore!.dispatchEvent(new Event("input", { bubbles: true }));

    // Simulate SSE rerender of another task while inline title draft is active
    mount.replaceChildren(renderWith([t1, { ...t2, title: "Other updated" }]));
    const inputAfterRerender = mount.querySelector<HTMLInputElement>(
      `[data-inline-title-input="${t1.id}"]`,
    );
    expect(inputAfterRerender?.value).toBe("Draft title in progress");

    // Failed Enter keeps the draft and shows error
    inputAfterRerender!.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as KeyboardEvent,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(mount.querySelector("[data-list-mutation-error]")).not.toBeNull();
    const inputAfterError = mount.querySelector<HTMLInputElement>(
      `[data-inline-title-input="${t1.id}"]`,
    );
    expect(inputAfterError?.value).toBe("Draft title in progress");

    // Successful Enter closes inline edit, clears draft, and calls onRefresh
    patchShouldFail = false;
    inputAfterError!.value = "Edited title";
    inputAfterError!.dispatchEvent(new Event("input", { bubbles: true }));
    inputAfterError!.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as KeyboardEvent,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(
      mount.querySelector<HTMLInputElement>(`[data-inline-title-input="${t1.id}"]`),
    ).toBeNull();

    // Fresh server render uses new title; Escape discards any new edit draft
    mount.replaceChildren(renderWith([{ ...t1, title: "Edited title", version: 2 }, t2]));
    mount.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${t1.id}"]`)?.dispatchEvent(
      new win.MouseEvent("dblclick", { bubbles: true }) as unknown as MouseEvent,
    );
    const reopened = mount.querySelector<HTMLInputElement>(
      `[data-inline-title-input="${t1.id}"]`,
    );
    expect(reopened?.value).toBe("Edited title");
    reopened!.value = "Discard me";
    reopened!.dispatchEvent(new Event("input", { bubbles: true }));
    reopened!.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as KeyboardEvent,
    );
    mount.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${t1.id}"]`)?.dispatchEvent(
      new win.MouseEvent("dblclick", { bubbles: true }) as unknown as MouseEvent,
    );
    expect(
      mount.querySelector<HTMLInputElement>(`[data-inline-title-input="${t1.id}"]`)?.value,
    ).toBe("Edited title");
  });

  it("renders mutation failures into the currently mounted list after an intervening rerender and restores section-delete fallback", async () => {
    setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    const t1 = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Pending error task",
      sectionId: SEC_1,
      sortOrder: "a0",
    });

    let rejectMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      rejectMutation = resolve;
    });
    const deleteBodies: Array<{ fallbackSectionId?: string | null; expectedVersion?: number }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes(`/tasks/${t1.id}`)) {
          await mutationGate;
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL_ERROR", message: "Delayed failure" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "DELETE" && url.includes(`/sections/${SEC_1}`)) {
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          deleteBodies.push(body);
          return new Response(
            JSON.stringify({ contractVersion: 1, deletedSectionId: SEC_1 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: PRJ_ID, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const renderList = (activeSections = sections) =>
      renderTaskListView({
        project,
        tasks: [t1],
        sections: activeSections,
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      });

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(renderList());

    // Start a pending status mutation, then detach the original container via rerender
    mount.querySelector<HTMLButtonElement>(`[data-task-complete-toggle="${t1.id}"]`)?.click();
    mount.replaceChildren(renderList());
    rejectMutation();
    await new Promise((r) => setTimeout(r, 15));
    expect(mount.querySelector("[data-list-mutation-error]")).not.toBeNull();

    // Open section deletion confirm, pick SEC_2 fallback, and verify rerender preserves it
    mount.querySelector<HTMLButtonElement>(`[data-section-delete="${SEC_1}"]`)?.click();
    const fallbackSelect = mount.querySelector<HTMLSelectElement>(
      `[data-section-delete-fallback="${SEC_1}"]`,
    );
    expect(fallbackSelect).not.toBeNull();
    fallbackSelect!.value = SEC_2;
    fallbackSelect!.dispatchEvent(new Event("change", { bubbles: true }));

    mount.replaceChildren(renderList(sections));
    expect(
      mount.querySelector<HTMLSelectElement>(`[data-section-delete-fallback="${SEC_1}"]`)?.value,
    ).toBe(SEC_2);

    // When SEC_2 disappears on rerender, fallback clamps cleanly to "" (null on confirm)
    mount.replaceChildren(renderList([sections[0]!]));
    expect(
      mount.querySelector<HTMLSelectElement>(`[data-section-delete-fallback="${SEC_1}"]`)?.value,
    ).toBe("");
    mount.querySelector<HTMLButtonElement>(`[data-section-delete-submit="${SEC_1}"]`)?.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(deleteBodies).toEqual([
      { fallbackSectionId: null, expectedVersion: 1 },
    ]);
  });

  it("preserves live task-creation draft across local rerenders, queues rapid mutations, and blocks section D&D on sectionsLoadError", async () => {
    setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    const t1 = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Rapid task 1",
      sectionId: SEC_1,
      sortOrder: "a0",
    });
    const t2 = makeTask({
      id: "tsk_00000000000000000000000002",
      title: "Rapid task 2",
      sectionId: SEC_1,
      sortOrder: "a1",
    });

    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });
    const patchedTaskIds: string[] = [];
    let patchCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes("/api/v1/tasks/")) {
          patchCount += 1;
          const id = url.split("/api/v1/tasks/")[1] ?? "";
          if (patchCount === 1) {
            await firstPatchGate;
          }
          patchedTaskIds.push(id);
          const task = id.includes("000001") ? t1 : t2;
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              task: { ...task, statusId: STS_DONE, completedAt: "2026-12-06T00:00:00.000Z", version: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: PRJ_ID, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const onRefresh = vi.fn();
    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: [t1, t2],
        sections,
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh,
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );

    // Type into main task creation form, then trigger local rerender via row selection
    mount.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    const draftInput = mount.querySelector<HTMLInputElement>("[data-task-title-input]");
    const draftStatus = mount.querySelector<HTMLSelectElement>("[data-task-status-select]");
    draftInput!.value = "Draft before select";
    draftInput!.dispatchEvent(new Event("input", { bubbles: true }));
    draftStatus!.value = STS_DONE;
    draftStatus!.dispatchEvent(new Event("change", { bubbles: true }));

    mount.querySelector<HTMLInputElement>(`[data-list-gutter="${t1.id}"]`)?.click();
    expect(
      mount.querySelector<HTMLInputElement>("[data-task-title-input]")?.value,
    ).toBe("Draft before select");
    expect(
      mount.querySelector<HTMLSelectElement>("[data-task-status-select]")?.value,
    ).toBe(STS_DONE);

    // Click complete on two tasks before the first PATCH settles: both requests queue and commit
    mount.querySelector<HTMLButtonElement>(`[data-task-complete-toggle="${t1.id}"]`)?.click();
    mount.querySelector<HTMLButtonElement>(`[data-task-complete-toggle="${t2.id}"]`)?.click();
    await Promise.resolve();
    releaseFirstPatch();
    await new Promise((r) => setTimeout(r, 20));
    expect(patchedTaskIds).toEqual([t1.id, t2.id]);
    expect(onRefresh).toHaveBeenCalledTimes(2);

    // Blocked sections mode renders alert and disables section D&D + section selectors
    const blockedEl = renderTaskListView({
      project,
      tasks: [t1, t2],
      sections: [],
      sectionsLoadError: "Failed to load sections",
      i18n: makeI18n("en"),
      draftTitle: "",
      draftStatusId: STS_TODO,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      selectedTaskId: null,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
    });
    expect(blockedEl.querySelector("[data-sections-load-error]")?.textContent).toBe(
      "Failed to load sections",
    );
    expect(
      blockedEl.querySelector(`[data-task-row="${t1.id}"]`)?.getAttribute("draggable"),
    ).toBeNull();
    blockedEl.querySelector<HTMLButtonElement>("[data-bulk-clear]")?.click();
    blockedEl.querySelector<HTMLElement>(`[data-list-gutter="${t1.id}"]`)?.click();
    expect(
      blockedEl.querySelector<HTMLSelectElement>("[data-bulk-section]")?.disabled,
    ).toBe(true);
  });

  it("advances task expectedVersion across queued edits to the same task", async () => {
    setupDom();
    const freshPrjId = "prj_00000000000000000000000088" as ProjectId;
    const project: ProjectDto = {
      ...makeProject("member"),
      id: freshPrjId,
      statuses: [
        { id: STS_TODO, projectId: freshPrjId, name: "Todo", category: "todo", position: 10 },
        { id: STS_DONE, projectId: freshPrjId, name: "Done", category: "done", position: 20 },
      ],
    };
    const t1 = makeTask({
      id: "tsk_00000000000000000000000088",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      title: "Same-task queue",
      version: 1,
    });

    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });
    const patchRequests: Array<{ expectedVersion?: number; statusId?: string | null }> = [];
    let callIdx = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes(`/tasks/${t1.id}`)) {
          callIdx += 1;
          const body = JSON.parse(String(init?.body)) as {
            expectedVersion?: number;
            statusId?: string | null;
          };
          patchRequests.push(body);
          if (callIdx === 1) {
            await firstPatchGate;
            return new Response(
              JSON.stringify({
                contractVersion: 1,
                task: { ...t1, completedAt: "2026-12-06T00:00:00.000Z", version: 2 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              task: { ...t1, statusId: STS_DONE, version: 3 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: freshPrjId, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: [t1],
        sections: [],
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );

    // Queue first edit on t1 (version 1)
    mount.querySelector<HTMLButtonElement>(`[data-task-complete-toggle="${t1.id}"]`)?.click();
    // Open inline status edit & queue second edit on t1 BEFORE first PATCH settles
    mount.querySelector<HTMLButtonElement>(`[data-inline-edit-status="${t1.id}"]`)?.click();
    const statusSel = mount.querySelector<HTMLSelectElement>(
      `[data-inline-status-select="${t1.id}"]`,
    );
    expect(statusSel).not.toBeNull();
    statusSel!.value = STS_DONE;
    statusSel!.dispatchEvent(new Event("change", { bubbles: true }));

    await Promise.resolve();
    releaseFirstPatch();
    await new Promise((r) => setTimeout(r, 20));

    expect(patchRequests.length).toBe(2);
    expect(patchRequests[0]?.expectedVersion).toBe(1);
    expect(patchRequests[1]?.expectedVersion).toBe(2);
    expect(patchRequests[1]?.statusId).toBe(STS_DONE);
  });

  it("snapshots bulk-action targets before queueing consecutive bulk actions", async () => {
    setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    const t1 = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Bulk snap 1",
      sectionId: SEC_1,
      sortOrder: "a0",
    });
    const t2 = makeTask({
      id: "tsk_00000000000000000000000002",
      title: "Bulk snap 2",
      sectionId: SEC_1,
      sortOrder: "a1",
    });

    let releaseFirstBulk!: () => void;
    const firstBulkGate = new Promise<void>((resolve) => {
      releaseFirstBulk = resolve;
    });
    const bulkCalls: Array<{ action: string; taskIds: string[] }> = [];
    let callCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.action) {
          callCount += 1;
          bulkCalls.push({ action: body.action, taskIds: body.taskIds });
          if (callCount === 1) {
            await firstBulkGate;
          }
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              operationId: `bop_${callCount}`,
              projectId: PRJ_ID,
              action: body.action,
              affectedCount: body.taskIds.length,
              tasks: [],
              deletedTaskIds: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: PRJ_ID, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: [t1, t2],
        sections,
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );

    mount.querySelector<HTMLElement>("[data-list-gutter]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-bulk-select-all]")!.click();
    mount.querySelector<HTMLButtonElement>("[data-allow-batches]")?.click();

    const bulkStatus = mount.querySelector<HTMLSelectElement>("[data-bulk-status]");
    bulkStatus!.value = STS_DONE;
    bulkStatus!.dispatchEvent(new Event("change", { bubbles: true }));

    const bulkSection = mount.querySelector<HTMLSelectElement>("[data-bulk-section]");
    bulkSection!.value = SEC_2;
    bulkSection!.dispatchEvent(new Event("change", { bubbles: true }));

    await Promise.resolve();
    releaseFirstBulk();
    await new Promise((r) => setTimeout(r, 20));

    expect(bulkCalls).toEqual([
      { action: "setStatus", taskIds: [t1.id, t2.id] },
      { action: "setSection", taskIds: [t1.id, t2.id] },
    ]);
  });

  it("defaults Board view to section columns, preserves failed quick-add drafts, and surfaces createError", async () => {
    setupDom();
    const sections = makeSections();
    const t1 = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Board task",
      sectionId: SEC_1,
      statusId: STS_TODO,
    });

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    let shouldFail = true;
    const renderBoard = (createError = "") =>
      renderBoardView({
        project: makeProject("member"),
        tasks: [t1],
        sections,
        createError,
        i18n: makeI18n("en"),
        selectedTaskId: null,
        onQuickAddTask: async () => {
          if (shouldFail) return false;
          // Simulate shell re-rendering Board with new task BEFORE promise resolves true
          mount.replaceChildren(renderBoard());
          return true;
        },
        onSelectTask: () => {},
        onRefresh: () => {},
      });

    const secBoard = renderBoard();
    mount.replaceChildren(secBoard);
    expect(
      secBoard.querySelector(`[data-board-column="${SEC_1}"]`),
    ).not.toBeNull();
    expect(
      secBoard.querySelector(`[data-board-column="${STS_TODO}"]`),
    ).toBeNull();

    // Failed quick-add retains draft across error re-render and renders createError banner
    const quickInput = mount.querySelector<HTMLInputElement>(
      `[data-board-quick-add-input="${SEC_1}"]`,
    );
    quickInput!.value = "Keep my draft";
    quickInput!.dispatchEvent(new Event("input", { bubbles: true }));
    mount
      .querySelector<HTMLFormElement>(`[data-board-quick-add="${SEC_1}"]`)
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    mount.replaceChildren(renderBoard("Validation failed"));
    expect(
      mount.querySelector<HTMLInputElement>(`[data-board-quick-add-input="${SEC_1}"]`)?.value,
    ).toBe("Keep my draft");
    expect(mount.querySelector("[data-board-error]")?.textContent).toBe("Validation failed");

    // Successful quick-add clears draft on the newly mounted replacement board
    shouldFail = false;
    mount
      .querySelector<HTMLFormElement>(`[data-board-quick-add="${SEC_1}"]`)
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(
      mount.querySelector<HTMLInputElement>(`[data-board-quick-add-input="${SEC_1}"]`)?.value,
    ).toBe("");

    const statusBoard = renderBoardView({
      project: makeProject("member"),
      tasks: [t1],
      sections: [],
      i18n: makeI18n("en"),
      selectedTaskId: null,
      onSelectTask: () => {},
      onRefresh: () => {},
    });
    expect(
      statusBoard.querySelector(`[data-board-column="${STS_TODO}"]`),
    ).not.toBeNull();
  });

  it("preserves board section rename and add drafts across shell rerenders and failed submits", async () => {
    setupDom();
    const project = makeProject("member");
    const sections = makeSections();
    const t1 = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Board task",
      sectionId: SEC_1,
      statusId: STS_TODO,
    });
    let renameFail = true;
    let createFail = true;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes(`/sections/${SEC_1}`)) {
          if (renameFail) {
            return new Response(
              JSON.stringify({
                error: { code: "INTERNAL_ERROR", message: "Rename failed" },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          const body = JSON.parse(String(init?.body)) as { name: string };
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              section: { ...sections[0]!, name: body.name, version: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "POST" && url.endsWith(`/projects/${PRJ_ID}/sections`)) {
          if (createFail) {
            return new Response(
              JSON.stringify({
                error: { code: "INTERNAL_ERROR", message: "Create section failed" },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          const body = JSON.parse(String(init?.body)) as { name: string };
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              section: {
                id: "sec_00000000000000000000000003" as SectionId,
                workspaceId: WS_ID,
                projectId: PRJ_ID,
                name: body.name,
                sortOrder: "a2",
                version: 1,
                createdBy: USR_1,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }),
    );

    const onRefresh = vi.fn();
    const mount = document.createElement("div");
    document.body.appendChild(mount);
    const renderBoardWith = (taskList = [t1]) =>
      renderBoardView({
        project,
        tasks: taskList,
        sections,
        i18n: makeI18n("en"),
        selectedTaskId: null,
        onSelectTask: () => {},
        onRefresh,
      });

    mount.replaceChildren(renderBoardWith([t1]));

    mount.querySelector<HTMLButtonElement>(`[data-board-rename-section="${SEC_1}"]`)?.click();
    const renameInput = mount.querySelector<HTMLInputElement>(
      `[data-board-rename-input="${SEC_1}"]`,
    );
    expect(renameInput).not.toBeNull();
    renameInput!.value = "Backlog v2";
    renameInput!.dispatchEvent(new Event("input", { bubbles: true }));

    mount.querySelector<HTMLButtonElement>("[data-board-add-section]")?.click();
    const addInput = mount.querySelector<HTMLInputElement>(
      "[data-board-add-section-input]",
    );
    expect(addInput).not.toBeNull();
    addInput!.value = "QA Queue";
    addInput!.dispatchEvent(new Event("input", { bubbles: true }));

    // Simulate shell/SSE rerender while both board section editors have unsaved drafts
    mount.replaceChildren(renderBoardWith([{ ...t1, title: "Updated via SSE" }]));
    expect(
      mount.querySelector<HTMLInputElement>(`[data-board-rename-input="${SEC_1}"]`)?.value,
    ).toBe("Backlog v2");
    expect(
      mount.querySelector<HTMLInputElement>("[data-board-add-section-input]")?.value,
    ).toBe("QA Queue");

    // Failing rename submit keeps form + draft open and displays error
    mount
      .querySelector<HTMLFormElement>(`[data-board-rename-form="${SEC_1}"]`)
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(mount.querySelector<HTMLElement>("[data-board-error]")?.hidden).toBe(false);
    expect(
      mount.querySelector<HTMLInputElement>(`[data-board-rename-input="${SEC_1}"]`)?.value,
    ).toBe("Backlog v2");

    // Succeeding rename closes form & clears draft
    renameFail = false;
    mount
      .querySelector<HTMLFormElement>(`[data-board-rename-form="${SEC_1}"]`)
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(
      mount.querySelector<HTMLInputElement>(`[data-board-rename-input="${SEC_1}"]`),
    ).toBeNull();

    // Failing add-section keeps form + draft open, succeeding clears & closes
    mount
      .querySelector<HTMLFormElement>("[data-board-add-section-form]")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(mount.querySelector<HTMLElement>("[data-board-error]")?.hidden).toBe(false);
    expect(
      mount.querySelector<HTMLInputElement>("[data-board-add-section-input]")?.value,
    ).toBe("QA Queue");

    createFail = false;
    mount
      .querySelector<HTMLFormElement>("[data-board-add-section-form]")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(mount.querySelector("[data-board-add-section-input]")).toBeNull();
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it("ignores async board section callbacks after switching to another project", async () => {
    setupDom();
    const projectA = makeProject("member");
    const projectBId = "prj_00000000000000000000000002" as ProjectId;
    const projectB: ProjectDto = {
      ...projectA,
      id: projectBId,
      name: "Project B",
      statuses: projectA.statuses.map((s) => ({ ...s, projectId: projectBId })),
    };
    const sectionsA = makeSections();
    const sectionsB: ProjectSectionDto[] = [
      {
        ...sectionsA[0]!,
        id: "sec_00000000000000000000000099" as SectionId,
        projectId: projectBId,
        name: "B Backlog",
      },
    ];

    let releaseCreateA!: () => void;
    const createAGate = new Promise<void>((resolve) => {
      releaseCreateA = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST" && url.includes(`/projects/${PRJ_ID}/sections`)) {
          await createAGate;
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              section: {
                id: "sec_00000000000000000000000088" as SectionId,
                workspaceId: WS_ID,
                projectId: PRJ_ID,
                name: "Project A Section",
                sortOrder: "a9",
                version: 1,
                createdBy: USR_1,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }),
    );

    const onRefreshA = vi.fn();
    const onRefreshB = vi.fn();
    const mount = document.createElement("div");
    document.body.appendChild(mount);

    mount.replaceChildren(
      renderBoardView({
        project: projectA,
        tasks: [],
        sections: sectionsA,
        i18n: makeI18n("en"),
        selectedTaskId: null,
        onSelectTask: () => {},
        onRefresh: onRefreshA,
      }),
    );
    mount.querySelector<HTMLButtonElement>("[data-board-add-section]")?.click();
    const inputA = mount.querySelector<HTMLInputElement>("[data-board-add-section-input]");
    inputA!.value = "Project A Section";
    inputA!.dispatchEvent(new Event("input", { bubbles: true }));
    mount
      .querySelector<HTMLFormElement>("[data-board-add-section-form]")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    // Switch to project B before project A's section creation settles
    mount.replaceChildren(
      renderBoardView({
        project: projectB,
        tasks: [],
        sections: sectionsB,
        i18n: makeI18n("en"),
        selectedTaskId: null,
        onSelectTask: () => {},
        onRefresh: onRefreshB,
      }),
    );
    mount.querySelector<HTMLButtonElement>("[data-board-add-section]")?.click();
    const inputB = mount.querySelector<HTMLInputElement>("[data-board-add-section-input]");
    inputB!.value = "Project B Draft";
    inputB!.dispatchEvent(new Event("input", { bubbles: true }));

    releaseCreateA();
    await new Promise((r) => setTimeout(r, 20));

    expect(
      mount.querySelector<HTMLInputElement>("[data-board-add-section-input]")?.value,
    ).toBe("Project B Draft");
    expect(onRefreshA).not.toHaveBeenCalled();
  });

  it("uses shared completion definition on row toggle, anchors columns popover, and populates async assignee select", async () => {
    setupDom();
    const freshPrjId = "prj_00000000000000000000000099" as ProjectId;
    const project: ProjectDto = {
      ...makeProject("member"),
      id: freshPrjId,
      statuses: [
        { id: STS_TODO, projectId: freshPrjId, name: "Todo", category: "todo", position: 10 },
        { id: STS_DONE, projectId: freshPrjId, name: "Done", category: "done", position: 20 },
      ],
    };
    const doneTask = makeTask({
      id: "tsk_00000000000000000000000009",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      title: "Done via category only",
      statusId: STS_DONE,
      completedAt: null,
    });
    let secFail = true;
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        requests.push({ url, method, body });
        if (method === "POST" && url.endsWith("/tasks") && secFail) {
          return new Response("{}", { status: 503 });
        }
        if (url.includes("/members")) {
          await new Promise((r) => setTimeout(r, 10));
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              projectId: freshPrjId,
              members: [
                {
                  userId: USR_2,
                  displayName: "Bob Fresh",
                  email: "bob@example.com",
                  projectRole: "member",
                  workspaceRole: "member",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, task: { ...doneTask, statusId: STS_TODO, version: 2 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const mount = document.createElement("div");
    document.body.appendChild(mount);
    const renderList = () =>
      renderTaskListView({
        project,
        tasks: [doneTask],
        sections: [],
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      });
    mount.replaceChildren(renderList());

    // Popover anchored inside .prood-columns-popover-wrap alongside [data-list-columns-toggle]
    const wrap = mount.querySelector(".prood-columns-popover-wrap");
    expect(wrap?.querySelector("[data-list-columns-toggle]")).not.toBeNull();
    expect(wrap?.querySelector("[data-list-columns-menu]")).not.toBeNull();

    // A Done-category task remains open until explicitly completed.
    const completeBtn = mount.querySelector<HTMLButtonElement>(
      `[data-task-complete-toggle="${doneTask.id}"]`,
    );
    expect(completeBtn?.classList.contains("is-completed")).toBe(false);
    completeBtn?.click();
    await new Promise((r) => setTimeout(r, 10));
    const patchCall = requests.find(
      (r) => r.method === "PATCH" && r.url.endsWith(`/tasks/${doneTask.id}`),
    );
    expect(patchCall?.body).toMatchObject({ completedAt: expect.any(String) });
    expect(patchCall?.body).not.toHaveProperty("statusId");

    // Clicking inline assignee edit updates the latest mounted select even across container replacement
    mount
      .querySelector<HTMLButtonElement>(`[data-inline-edit-assignee="${doneTask.id}"]`)
      ?.click();
    mount.replaceChildren(renderList());
    await new Promise((r) => setTimeout(r, 30));
    const optsText = [
      ...mount.querySelectorAll(`[data-inline-assignee-select="${doneTask.id}"] option`),
    ].map((o) => o.textContent);
    expect(optsText).toContain("Bob Fresh");

    // Bulk assignee select also populates once members are in cache and selected task re-renders;
    // a failed section submission can be retried without overwriting the next draft;
    // headerless section group ignores collapse state stored under status:none.
    const renderSectionList = (groupBy: "status" | "section", withSections = true) =>
      renderTaskListView({
        project,
        tasks: [doneTask],
        sections: withSections ? makeSections() : [],
        layout: { groupBy },
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      });

    mount.replaceChildren(renderSectionList("section", true));
    mount.querySelector<HTMLButtonElement>(`[data-section-quick-open="${SEC_1}"]`)!.click();
    const secQuick = mount.querySelector<HTMLInputElement>(
      `[data-section-quick-add="${SEC_1}"]`,
    );
    secQuick!.value = "Keep section draft";
    secQuick!.dispatchEvent(new Event("input", { bubbles: true }));
    mount
      .querySelector<HTMLFormElement>(`[data-section-quick-add-form="${SEC_1}"]`)
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    mount.replaceChildren(renderSectionList("section", true));
    const failed = mount.querySelector<HTMLElement>("[data-section-submission]")!;
    expect(failed.textContent).toContain("Keep section draft");
    const nextInput = mount.querySelector<HTMLInputElement>(`[data-section-quick-add="${SEC_1}"]`)!;
    nextInput.value = "Next draft";
    nextInput.dispatchEvent(new Event("input", { bubbles: true }));
    secFail = false;
    failed.querySelector("button")!.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(mount.querySelector("[data-section-submission]")).toBeNull();
    expect(nextInput.value).toBe("Next draft");
    const creates = requests.filter((req) => req.method === "POST" && req.url.endsWith("/tasks"));
    expect(creates).toHaveLength(2);
    expect(creates[1]!.body).toEqual(creates[0]!.body);

    // Collapsing status "none" or unsectioned group does NOT hide tasks when header is hidden
    const unsectionedTask = makeTask({
      id: "tsk_00000000000000000000000010",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      title: "Orphan status task",
      sectionId: null,
      statusId: null,
    });
    const renderUnsectioned = (groupBy: "status" | "section") =>
      renderTaskListView({
        project,
        tasks: [unsectionedTask],
        sections: [],
        layout: { groupBy },
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      });
    mount.replaceChildren(renderUnsectioned("status"));
    mount.querySelector<HTMLButtonElement>('[data-section-collapse="none"]')?.click();
    expect(mount.querySelector(`[data-task-row="${unsectionedTask.id}"]`)).toBeNull();
    mount.replaceChildren(renderUnsectioned("section"));
    expect(mount.querySelector(`[data-task-row="${unsectionedTask.id}"]`)).not.toBeNull();

    // Collapsing all subtasks globally still permits individual parent expansion
    const pGlobal = makeTask({
      id: "tsk_00000000000000000000000011",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      title: "Global Collapse Parent",
      sectionId: null,
    });
    const cGlobal = makeTask({
      id: "tsk_00000000000000000000000012",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      parentTaskId: pGlobal.id,
      title: "Global Collapse Child",
      sectionId: null,
    });
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: [pGlobal, cGlobal],
        sections: [],
        layout: { groupBy: "section", subtasksExpanded: false },
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );
    expect(mount.querySelector(`[data-task-row="${cGlobal.id}"]`)).toBeNull();
    mount
      .querySelector<HTMLButtonElement>(`[data-subtask-toggle="${pGlobal.id}"]`)
      ?.click();
    expect(mount.querySelector(`[data-task-row="${cGlobal.id}"]`)).not.toBeNull();

    // No-status board column quick-add preserves explicit statusId: null (vs undefined on section quick-add)
    const noStatusTask = makeTask({
      id: "tsk_00000000000000000000000013",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      title: "Orphan board item",
      statusId: null,
    });
    const quickArgs: Array<{ statusId: StatusId | null | undefined; sectionId: SectionId | null | undefined }> = [];
    mount.replaceChildren(
      renderBoardView({
        project,
        tasks: [noStatusTask],
        sections: [],
        layout: { groupBy: "status" },
        i18n: makeI18n("en"),
        selectedTaskId: null,
        onQuickAddTask: async (_t, s, sec) => {
          quickArgs.push({ statusId: s, sectionId: sec });
          return true;
        },
        onSelectTask: () => {},
        onRefresh: () => {},
      }),
    );
    const noStatusInput = mount.querySelector<HTMLInputElement>(
      '[data-board-quick-add-input="status:none"]',
    );
    noStatusInput!.value = "Stay unstatused";
    mount
      .querySelector<HTMLFormElement>('[data-board-quick-add="status:none"]')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(quickArgs).toEqual([{ statusId: null, sectionId: undefined }]);

    // Cross-group drop is rejected when grouped by status
    const todoTask = makeTask({
      id: "tsk_00000000000000000000000014",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      title: "Todo row",
      statusId: STS_TODO,
    });
    const doneRowTask = makeTask({
      id: "tsk_00000000000000000000000015",
      projectId: freshPrjId,
      effectiveProjectId: freshPrjId,
      title: "Done row",
      statusId: STS_DONE,
    });
    const crossReorders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        crossReorders.push(String(input));
        return new Response(
          JSON.stringify({ contractVersion: 1, projectId: freshPrjId, members: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    mount.replaceChildren(
      renderTaskListView({
        project,
        tasks: [todoTask, doneRowTask],
        sections: [],
        layout: { groupBy: "status" },
        i18n: makeI18n("en"),
        draftTitle: "",
        draftStatusId: STS_TODO,
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onRefresh: () => {},
        onDraftChange: () => {},
        onSubmitCreate: () => {},
      }),
    );
    mount
      .querySelector<HTMLElement>(`[data-task-row="${todoTask.id}"]`)
      ?.dispatchEvent(new Event("dragstart", { bubbles: true }));
    mount
      .querySelector<HTMLElement>(`[data-task-row="${doneRowTask.id}"]`)
      ?.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(crossReorders.some((u) => u.includes("/reorder"))).toBe(false);
  });
});

describe("Stage 4.5 PR 31: Shortcuts & i18n parity", () => {
  it("opens shortcuts on '?' while ignoring editable inputs and IME composition", () => {
    const win = setupDom();
    const openShortcuts = vi.fn();
    const ctx: WorkspaceShortcutContext = {
      isAuthenticated: true,
      isSpecialRoute: false,
      hasActiveWorkspace: true,
      hasVisibleTaskPane: false,
      hasTaskPane: false,
      activeTaskId: null,
      getNavigableTasks: () => [],
      openSearch: vi.fn(),
      openShortcuts,
      closeTaskPane: vi.fn(),
      switchView: vi.fn(),
      moveTaskSelection: vi.fn(),
      openTaskPane: vi.fn(),
    };

    const keyEv = new win.KeyboardEvent("keydown", { key: "?" });
    handleWorkspaceKeydown(keyEv as unknown as KeyboardEvent, ctx);
    expect(openShortcuts).toHaveBeenCalledTimes(1);

    const imeEv = new win.KeyboardEvent("keydown", { key: "?", isComposing: true });
    handleWorkspaceKeydown(imeEv as unknown as KeyboardEvent, ctx);
    expect(openShortcuts).toHaveBeenCalledTimes(1);
  });

  it("provides distinct non-empty JA translations for all PR 31 keys and aligned view catalogs", () => {
    expect(Object.keys(viewsJaMessages).sort()).toEqual(
      Object.keys(viewsEnMessages).sort(),
    );
    const pr31Prefixes = [
      "sections.",
      "list.",
      "bulk.",
      "shortcuts.",
      "filter.section",
      "filter.excludeSubtasksChip",
      "board.groupByLabel",
      "board.column.add",
      "board.column.rename",
      "board.column.delete",
      "board.card.moveSection",
      "taskPane.subtaskPlaceholder",
      "taskPane.addSubtaskSubmit",
    ];
    for (const key of Object.keys(viewsEnMessages) as Array<keyof typeof viewsEnMessages>) {
      expect(viewsJaMessages[key]).toBeTruthy();
      if (pr31Prefixes.some((prefix) => key.startsWith(prefix))) {
        expect(viewsJaMessages[key]).not.toBe(viewsEnMessages[key]);
      }
    }
  });

  it("preserves queued local layout changes during view-tab refreshes", async () => {
    setupDom();
    const project = makeProject("member");
    const tabId = "vtb_00000000000000000000000001" as ProjectViewTabId;
    const baseTab: ProjectViewTabDto = {
      id: tabId,
      workspaceId: WS_ID,
      projectId: PRJ_ID,
      name: "Sprint View",
      icon: null,
      viewKind: "list",
      filters: {},
      layout: {},
      position: 1,
      isDefault: false,
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });
    const patchPayloads: Array<{ layout?: ProjectViewLayoutDto; expectedVersion: number }> = [];
    let patchCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes(`/views/${tabId}`)) {
          patchCount += 1;
          const body = JSON.parse(String(init?.body)) as {
            layout?: ProjectViewLayoutDto;
            expectedVersion: number;
          };
          patchPayloads.push(body);
          if (patchCount === 1) {
            await firstPatchGate;
            return new Response(
              JSON.stringify({
                contractVersion: 1,
                tab: { ...baseTab, layout: body.layout ?? {}, version: 2 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              tab: { ...baseTab, layout: body.layout ?? {}, version: 3 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url.endsWith(`/projects/${PRJ_ID}/views`)) {
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              tabs: [{ ...baseTab, layout: { groupBy: "status" }, version: 2 }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const runtime = new ShellWorkspaceRuntime({
      isConnected: false,
      authState: "authenticated",
      i18n: makeI18n("en"),
      sessionProfile: null,
      refreshSession: vi.fn(),
      ensureViewMessages: async () => {},
      ensureMountNodes: () => null,
    } as unknown as ConstructorParameters<typeof ShellWorkspaceRuntime>[0]);

    const internals = runtime as unknown as {
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      activeCustomViewTabId: ProjectViewTabId | null;
      projects: ProjectDto[];
      viewTabs: ProjectViewTabDto[];
      activeView: string;
      activeViewLayout: ProjectViewLayoutDto;
      handleViewLayoutChange: (nextLayout: ProjectViewLayoutDto) => Promise<void>;
      reloadViewTabs: (force?: boolean) => Promise<void>;
    };

    internals.activeWorkspaceId = WS_ID;
    internals.activeProjectId = PRJ_ID;
    internals.activeCustomViewTabId = tabId;
    internals.projects = [project];
    internals.viewTabs = [baseTab];
    internals.activeView = "list";

    const firstSave = internals.handleViewLayoutChange({ groupBy: "status" });
    await Promise.resolve();
    await internals.handleViewLayoutChange({ groupBy: "due" });
    expect(internals.activeViewLayout).toEqual({ groupBy: "due" });

    // SSE project.view_tab.updated triggers reloadViewTabs(true) with earlier server layout
    await internals.reloadViewTabs(true);
    expect(internals.activeViewLayout).toEqual({ groupBy: "due" });

    releaseFirstPatch();
    await firstSave;
    await new Promise((r) => setTimeout(r, 15));

    expect(patchPayloads).toEqual([
      { layout: { groupBy: "status" }, expectedVersion: 1 },
      { layout: { groupBy: "due" }, expectedVersion: 2 },
    ]);
    expect(internals.activeViewLayout).toEqual({ groupBy: "due" });
  });

  it("retains last section snapshot on reload failure and surfaces sectionsLoadError", async () => {
    setupDom();
    const project = makeProject("member");
    const otherPrjId = "prj_00000000000000000000000002" as ProjectId;
    const otherProject: ProjectDto = {
      ...project,
      id: otherPrjId,
      statuses: project.statuses.map((s) => ({ ...s, projectId: otherPrjId })),
    };
    const sections = makeSections();
    let sectionsCall = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes(`/projects/${PRJ_ID}/sections`)) {
          sectionsCall += 1;
          if (sectionsCall === 1) {
            return new Response(
              JSON.stringify({ contractVersion: 1, sections }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL_ERROR", message: "Sections offline" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes(`/projects/${otherPrjId}/sections`)) {
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL_ERROR", message: "Initial sections failed" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/tasks")) {
          return new Response(
            JSON.stringify({ contractVersion: 1, tasks: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/views")) {
          return new Response(
            JSON.stringify({ contractVersion: 1, tabs: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ error: { code: "NOT_FOUND", message: "none" } }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const runtime = new ShellWorkspaceRuntime({
      isConnected: false,
      authState: "authenticated",
      i18n: makeI18n("en"),
      sessionProfile: null,
      refreshSession: vi.fn(),
      ensureViewMessages: async () => {},
      ensureMountNodes: () => null,
    } as unknown as ConstructorParameters<typeof ShellWorkspaceRuntime>[0]);

    const internals = runtime as unknown as {
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      projects: ProjectDto[];
      sections: ProjectSectionDto[];
      sectionsLoadError: string;
      activeView: string;
      loadProjectData: (projectId: ProjectId) => Promise<void>;
    };

    internals.activeWorkspaceId = WS_ID;
    internals.activeProjectId = PRJ_ID;
    internals.projects = [project, otherProject];
    internals.activeView = "list";

    await internals.loadProjectData(PRJ_ID);
    expect(internals.sections.map((s) => s.id)).toEqual([SEC_1, SEC_2]);
    expect(internals.sectionsLoadError).toBe("");

    // Reload fails: retains last good section snapshot and records sectionsLoadError
    await internals.loadProjectData(PRJ_ID);
    expect(internals.sections.map((s) => s.id)).toEqual([SEC_1, SEC_2]);
    expect(internals.sectionsLoadError).not.toBe("");

    // Switching to another project with initial failure resets sections to [] and surfaces error
    internals.activeProjectId = otherPrjId;
    await internals.loadProjectData(otherPrjId);
    expect(internals.sections).toEqual([]);
    expect(internals.sectionsLoadError).not.toBe("");
  });

  it("keeps layout save queue running across intervening loadProjectData refreshes", async () => {
    setupDom();
    const project = makeProject("member");
    const tabId = "vtb_00000000000000000000000002" as ProjectViewTabId;
    const baseTab: ProjectViewTabDto = {
      id: tabId,
      workspaceId: WS_ID,
      projectId: PRJ_ID,
      name: "Board View",
      icon: null,
      viewKind: "list",
      filters: {},
      layout: {},
      position: 1,
      isDefault: false,
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });
    const patchPayloads: Array<{ layout?: ProjectViewLayoutDto; expectedVersion: number }> = [];
    let patchCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes(`/views/${tabId}`)) {
          patchCount += 1;
          const body = JSON.parse(String(init?.body)) as {
            layout?: ProjectViewLayoutDto;
            expectedVersion: number;
          };
          patchPayloads.push(body);
          if (patchCount === 1) {
            await firstPatchGate;
            return new Response(
              JSON.stringify({
                contractVersion: 1,
                tab: { ...baseTab, layout: body.layout ?? {}, version: 2 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              tab: { ...baseTab, layout: body.layout ?? {}, version: 3 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/tasks")) {
          return new Response(
            JSON.stringify({ contractVersion: 1, tasks: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/sections")) {
          return new Response(
            JSON.stringify({ contractVersion: 1, sections: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/views")) {
          return new Response(
            JSON.stringify({ contractVersion: 1, tabs: [baseTab] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ error: { code: "NOT_FOUND", message: "none" } }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const runtime = new ShellWorkspaceRuntime({
      isConnected: false,
      authState: "authenticated",
      i18n: makeI18n("en"),
      sessionProfile: null,
      refreshSession: vi.fn(),
      ensureViewMessages: async () => {},
      ensureMountNodes: () => null,
    } as unknown as ConstructorParameters<typeof ShellWorkspaceRuntime>[0]);

    const internals = runtime as unknown as {
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      activeCustomViewTabId: ProjectViewTabId | null;
      projects: ProjectDto[];
      viewTabs: ProjectViewTabDto[];
      viewTabsLoadedFor: ProjectId | null;
      activeView: string;
      activeViewLayout: ProjectViewLayoutDto;
      handleViewLayoutChange: (nextLayout: ProjectViewLayoutDto) => Promise<void>;
      loadProjectData: (projectId: ProjectId) => Promise<void>;
    };

    internals.activeWorkspaceId = WS_ID;
    internals.activeProjectId = PRJ_ID;
    internals.activeCustomViewTabId = tabId;
    internals.projects = [project];
    internals.viewTabs = [baseTab];
    internals.viewTabsLoadedFor = PRJ_ID;
    internals.activeView = "list";

    const firstSave = internals.handleViewLayoutChange({ groupBy: "status" });
    await Promise.resolve();
    await internals.handleViewLayoutChange({ groupBy: "due" });

    // An SSE task/section update triggers loadProjectData() while layout save #1 is in flight
    await internals.loadProjectData(PRJ_ID);

    releaseFirstPatch();
    await firstSave;
    await new Promise((r) => setTimeout(r, 20));

    expect(patchPayloads).toEqual([
      { layout: { groupBy: "status" }, expectedVersion: 1 },
      { layout: { groupBy: "due" }, expectedVersion: 2 },
    ]);
    expect(internals.activeViewLayout).toEqual({ groupBy: "due" });
  });

  it("surfaces viewTabsError and restores persisted layout on non-409 layout save failure", async () => {
    setupDom();
    const project = makeProject("member");
    const tabId = "vtb_00000000000000000000000003" as ProjectViewTabId;
    const baseTab: ProjectViewTabDto = {
      id: tabId,
      workspaceId: WS_ID,
      projectId: PRJ_ID,
      name: "Persisted Layout Tab",
      icon: null,
      viewKind: "list",
      filters: {},
      layout: { groupBy: "section" },
      position: 1,
      isDefault: false,
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if ((init?.method ?? "GET") === "PATCH" && url.includes(`/views/${tabId}`)) {
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL_ERROR", message: "Layout save failed" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }),
    );

    const runtime = new ShellWorkspaceRuntime({
      isConnected: false,
      authState: "authenticated",
      i18n: makeI18n("en"),
      sessionProfile: null,
      refreshSession: vi.fn(),
      ensureViewMessages: async () => {},
      ensureMountNodes: () => null,
    } as unknown as ConstructorParameters<typeof ShellWorkspaceRuntime>[0]);

    const internals = runtime as unknown as {
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      activeCustomViewTabId: ProjectViewTabId | null;
      projects: ProjectDto[];
      viewTabs: ProjectViewTabDto[];
      activeView: string;
      activeViewLayout: ProjectViewLayoutDto;
      viewTabsError: string;
      handleViewLayoutChange: (nextLayout: ProjectViewLayoutDto) => Promise<void>;
    };

    internals.activeWorkspaceId = WS_ID;
    internals.activeProjectId = PRJ_ID;
    internals.activeCustomViewTabId = tabId;
    internals.projects = [project];
    internals.viewTabs = [baseTab];
    internals.activeView = "list";
    internals.activeViewLayout = { groupBy: "section" };

    await internals.handleViewLayoutChange({ groupBy: "status" });
    expect(internals.viewTabsError).not.toBe("");
    expect(internals.activeViewLayout).toEqual({ groupBy: "section" });
  });

  it("resumes queued layout saves after switching projects while an earlier project PATCH is in flight", async () => {
    setupDom();
    const projectA = makeProject("member");
    const projectBId = "prj_00000000000000000000000002" as ProjectId;
    const projectB: ProjectDto = {
      ...projectA,
      id: projectBId,
      statuses: projectA.statuses.map((s) => ({ ...s, projectId: projectBId })),
    };
    const tabAId = "vtb_00000000000000000000000010" as ProjectViewTabId;
    const tabBId = "vtb_00000000000000000000000020" as ProjectViewTabId;
    const tabA: ProjectViewTabDto = {
      id: tabAId,
      workspaceId: WS_ID,
      projectId: PRJ_ID,
      name: "Tab A",
      icon: null,
      viewKind: "list",
      filters: {},
      layout: {},
      position: 1,
      isDefault: false,
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const tabB: ProjectViewTabDto = {
      ...tabA,
      id: tabBId,
      projectId: projectBId,
      name: "Tab B",
    };

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const patchedB: ProjectViewLayoutDto[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PATCH" && url.includes(`/views/${tabAId}`)) {
          await gateA;
          return new Response(
            JSON.stringify({ contractVersion: 1, tab: { ...tabA, version: 2 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "PATCH" && url.includes(`/views/${tabBId}`)) {
          const body = JSON.parse(String(init?.body)) as { layout?: ProjectViewLayoutDto };
          if (body.layout) patchedB.push(body.layout);
          return new Response(
            JSON.stringify({
              contractVersion: 1,
              tab: { ...tabB, layout: body.layout ?? {}, version: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }),
    );

    const runtime = new ShellWorkspaceRuntime({
      isConnected: false,
      authState: "authenticated",
      i18n: makeI18n("en"),
      sessionProfile: null,
      refreshSession: vi.fn(),
      ensureViewMessages: async () => {},
      ensureMountNodes: () => null,
    } as unknown as ConstructorParameters<typeof ShellWorkspaceRuntime>[0]);

    const internals = runtime as unknown as {
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      activeCustomViewTabId: ProjectViewTabId | null;
      projects: ProjectDto[];
      viewTabs: ProjectViewTabDto[];
      activeView: string;
      activeViewLayout: ProjectViewLayoutDto;
      cancelPendingProjectMutations: () => void;
      handleViewLayoutChange: (nextLayout: ProjectViewLayoutDto) => Promise<void>;
    };

    internals.activeWorkspaceId = WS_ID;
    internals.activeProjectId = PRJ_ID;
    internals.activeCustomViewTabId = tabAId;
    internals.projects = [projectA, projectB];
    internals.viewTabs = [tabA];
    internals.activeView = "list";

    const saveA = internals.handleViewLayoutChange({ groupBy: "status" });
    await Promise.resolve();

    // Switch to project B while A's layout save is still in flight
    internals.cancelPendingProjectMutations();
    internals.activeProjectId = projectBId;
    internals.activeCustomViewTabId = tabBId;
    internals.viewTabs = [tabB];
    await internals.handleViewLayoutChange({ groupBy: "due" });

    // Stale A completes afterward and must not clobber B
    releaseA();
    await saveA;
    await new Promise((r) => setTimeout(r, 15));

    expect(patchedB).toEqual([{ groupBy: "due" }]);
    expect(internals.activeViewLayout).toEqual({ groupBy: "due" });
  });
});
