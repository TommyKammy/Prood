import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { viewStyles as css } from "./view-styles.js";
import type { ProjectDto, ProjectSectionDto, TaskDto } from "@prood/contracts";
import type {
  ProjectId,
  SectionId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n } from "@prood/web/i18n";
import { jaMessages } from "../../apps/web/src/i18n/ja.js";
import { deferRender, holdRender } from "../../apps/web/src/render-session.js";
import { renderBoardView, resetBoardViewState } from "../../apps/web/src/task-board.js";
import { renderTaskListView, type TaskListViewOptions } from "../../apps/web/src/task-list.js";
import { moveToEditor } from "../../apps/web/src/task-list/keyboard.js";
import { resetTaskListState } from "../../apps/web/src/task-list/state.js";

const WS = "wks_01J00000000000000000000001" as WorkspaceId;
const PRJ = "prj_01J00000000000000000000001" as ProjectId;
const STS_TODO = "sts_01J00000000000000000000001" as StatusId;
const SEC_1 = "sec_01J00000000000000000000001" as SectionId;
const TSK_1 = "tsk_01J00000000000000000000001" as TaskPublicId;
const TSK_SUB = "tsk_01J00000000000000000000002" as TaskPublicId;
const USR = "usr_01J00000000000000000000001" as UserId;

function makeProject(): ProjectDto {
  return {
    id: PRJ,
    workspaceId: WS,
    name: "Polish",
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

function makeSection(): ProjectSectionDto {
  return {
    id: SEC_1,
    workspaceId: WS,
    projectId: PRJ,
    name: "Backlog",
    sortOrder: "a0",
    version: 1,
    createdBy: USR,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    deletedAt: null,
  } as ProjectSectionDto;
}

function makeTask(id: TaskPublicId, title: string, parentTaskId: TaskPublicId | null = null): TaskDto {
  return {
    id,
    workspaceId: WS,
    projectId: PRJ,
    effectiveProjectId: PRJ,
    sectionId: SEC_1,
    statusId: STS_TODO,
    parentTaskId,
    assigneeId: USR,
    assigneeDisplayName: "Admin",
    creatorId: USR,
    createdBy: USR,
    title,
    description: "",
    issueKey: null,
    branchName: null,
    taskKind: "task",
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    approvalStatus: null,
    progress: 0,
    estimateHours: null,
    actualHours: null,
    loggedHours: 0,
    startOn: null,
    dueOn: null,
    completedAt: null,
    cycleId: null,
    sortOrder: id === TSK_1 ? "a0" : "a1",
    position: id === TSK_1 ? 0 : 1,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    deletedAt: null,
    customFields: {},
  } as unknown as TaskDto;
}

function installHappyDom(): Window {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("HTMLButtonElement", win.HTMLButtonElement);
  vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
  vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
  vi.stubGlobal("MouseEvent", win.MouseEvent);
  vi.stubGlobal("CustomEvent", win.CustomEvent);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Element", win.Element);
  return win;
}

afterEach(() => {
  resetBoardViewState();
  resetTaskListState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Phase 26.5 Batch 2: UX-190b task pane, UX-190c list click, UX-190f board menus", () => {
  function mountList(overrides: Partial<TaskListViewOptions> = {}) {
    const onSelectTask = vi.fn();
    const list = renderTaskListView({
      project: makeProject(), tasks: [makeTask(TSK_1, "First task")], sections: [makeSection()],
      i18n: createI18n({ locale: "ja", catalogs: { ja: jaMessages } }),
      draftTitle: "", draftStatusId: "", creating: false, createError: "", createNotice: "",
      loadError: "", highlightedTaskId: null, onDraftChange: () => {}, onSubmitCreate: () => {},
      fieldViewKey: "list", onSelectTask, ...overrides,
    });
    document.body.replaceChildren(list);
    const click = () => list.querySelector("[data-inline-edit-title]")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    return { list, click, onSelectTask };
  }

  it("keeps row shortcuts out of IME composition and nested editors", () => {
    installHappyDom();
    const { list, onSelectTask } = mountList();
    const row = list.querySelector<HTMLElement>("[data-task-row]")!;
    const press = (target: Element, key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press(row, " ", { isComposing: true })).toBe(false);
    expect(press(row, "Enter", { altKey: true })).toBe(false);
    expect(onSelectTask).not.toHaveBeenCalled();
    expect(press(row, " ")).toBe(true);
    expect(onSelectTask).toHaveBeenCalledWith(TSK_1);
    press(row, "F2");
    const input = document.querySelector<HTMLInputElement>("[data-inline-title-input]")!;
    expect(press(input, "Enter", { isComposing: true })).toBe(false);
    expect(press(input, "Escape", { isComposing: true })).toBe(false);
    expect(input.isConnected).toBe(true);
    expect(press(input, "Escape")).toBe(true);
    expect(document.querySelector("[data-inline-title-input]")).toBeNull();
    expect(onSelectTask).toHaveBeenCalledTimes(1);
  });

  it("releases sidebar presses on cancellation and prioritizes a pending shell render", () => {
    vi.useFakeTimers();
    try {
      installHappyDom();
      const sidebar = document.createElement("aside");
      const full = vi.fn();
      const partial = vi.fn();
      holdRender(sidebar, "press");
      expect(deferRender(sidebar, "shell", full)).toBe(true);
      expect(deferRender(sidebar, "sidebar", partial)).toBe(true);
      window.dispatchEvent(new window.PointerEvent("pointercancel"));
      expect(full).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(full).toHaveBeenCalledTimes(1);
      expect(partial).not.toHaveBeenCalled();
      expect(deferRender(sidebar, "sidebar", partial)).toBe(false);
      holdRender(sidebar, "press");
      expect(deferRender(sidebar, "sidebar", partial)).toBe(true);
      window.dispatchEvent(new window.PointerEvent("pointerup"));
      vi.advanceTimersByTime(1);
      expect(partial).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a title press intact and opens the current row exactly once after a refresh", () => {
    vi.useFakeTimers();
    try {
      installHappyDom();
      const first = mountList();
      const viewport = first.list.querySelector<HTMLElement>("[data-list-scroll]")!;
      const title = first.list.querySelector("[data-inline-edit-title]")!;
      title.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true }));
      const refresh = vi.fn(() => mountList());
      expect(deferRender(viewport, "shell", refresh)).toBe(true);
      window.dispatchEvent(new window.PointerEvent("pointerup"));
      first.click();
      vi.advanceTimersByTime(50);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(title.isConnected).toBe(false);
      const latest = mountList({ tasks: [makeTask(TSK_1, "Updated title")] });
      vi.advanceTimersByTime(250);
      expect(first.onSelectTask).not.toHaveBeenCalled();
      expect(latest.onSelectTask).toHaveBeenCalledTimes(1);
      expect(latest.onSelectTask).toHaveBeenCalledWith(TSK_1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not replay a delayed click after removal, view or selection changes, or a second click", () => {
    vi.useFakeTimers();
    try {
      installHappyDom();
      for (const change of [{ tasks: [] }, { fieldViewKey: "other" }, { selectedTaskId: TSK_SUB },
        { project: { ...makeProject(), myRole: "viewer" as const } }]) {
        const first = mountList();
        first.click();
        const latest = mountList(change);
        vi.advanceTimersByTime(600);
        expect(first.onSelectTask).not.toHaveBeenCalled();
        expect(latest.onSelectTask).not.toHaveBeenCalled();
      }
      const first = mountList();
      first.click();
      const latest = mountList();
      latest.click();
      vi.advanceTimersByTime(250);
      expect(latest.list.querySelector("[data-inline-title-input]")).not.toBeNull();
      expect(first.onSelectTask).not.toHaveBeenCalled();
      expect(latest.onSelectTask).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens task detail on single-click of list title and edits inline on dblclick, F2, or menu", () => {
    vi.useFakeTimers();
    try {
      installHappyDom();
      const i18n = createI18n({ locale: "ja", catalogs: { ja: jaMessages } });
      const onSelectTask = vi.fn();
      const listEl = renderTaskListView({
        project: makeProject(),
        tasks: [makeTask(TSK_1, "First task")],
        sections: [makeSection()],
        i18n,
        draftTitle: "",
        draftStatusId: "",
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: null,
        onDraftChange: () => {},
        onSubmitCreate: () => {},
        onSelectTask,
        onRefresh: () => {},
      });
      document.body.appendChild(listEl);

      const titleBtn = listEl.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${TSK_1}"]`)!;
      expect(titleBtn).not.toBeNull();
      titleBtn.click();
      vi.advanceTimersByTime(250);
      expect(onSelectTask).toHaveBeenCalledWith(TSK_1);
      expect(listEl.querySelector(`[data-inline-title-input="${TSK_1}"]`)).toBeNull();

      // dblclick cancels pending single-click open and enters inline edit
      onSelectTask.mockClear();
      titleBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      titleBtn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      vi.advanceTimersByTime(250);
      expect(onSelectTask).not.toHaveBeenCalled();
      const inputAfterDbl = listEl.querySelector<HTMLInputElement>(`[data-inline-title-input="${TSK_1}"]`);
      expect(inputAfterDbl).not.toBeNull();
      inputAfterDbl!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      // keyboard activation (detail === 0) opens immediately without 220ms lag
      onSelectTask.mockClear();
      const activeTitleBtn = listEl.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${TSK_1}"]`)!;
      activeTitleBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
      expect(onSelectTask).toHaveBeenCalledWith(TSK_1);

      // F2 enters inline edit
      const row = listEl.querySelector<HTMLElement>(`[data-task-row="${TSK_1}"]`)!;
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
      const inputAfterF2 = listEl.querySelector<HTMLInputElement>(`[data-inline-title-input="${TSK_1}"]`);
      expect(inputAfterF2).not.toBeNull();
      inputAfterF2!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      // moveToEditor (Tab / Shift+Tab cell navigation) enters inline title edit instead of opening Task Detail
      onSelectTask.mockClear();
      const reopenedTitleBtn = listEl.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${TSK_1}"]`)!;
      const titleCell = reopenedTitleBtn.closest("td, th") as HTMLTableCellElement;
      const nextCell = titleCell.nextElementSibling as HTMLTableCellElement;
      const origGetClientRects = HTMLElement.prototype.getClientRects;
      HTMLElement.prototype.getClientRects = () => ([{}] as unknown as DOMRectList);
      try {
        expect(moveToEditor(nextCell, true)).toBe(true);
      } finally {
        HTMLElement.prototype.getClientRects = origGetClientRects;
      }
      expect(listEl.querySelector(`[data-inline-title-input="${TSK_1}"]`)).not.toBeNull();
      expect(onSelectTask).not.toHaveBeenCalled();

      // Slow native double-click (> 220ms, within 500ms) still enters inline edit
      // even if openTaskPane replaced the title button at 220ms.
      listEl.querySelector<HTMLInputElement>(`[data-inline-title-input="${TSK_1}"]`)!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const slowTitleBtn1 = listEl.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${TSK_1}"]`)!;
      slowTitleBtn1.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      vi.advanceTimersByTime(320);
      const rerenderedList = renderTaskListView({
        project: makeProject(),
        tasks: [makeTask(TSK_1, "First task")],
        sections: [makeSection()],
        i18n,
        draftTitle: "",
        draftStatusId: "",
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        selectedTaskId: TSK_1,
        onDraftChange: () => {},
        onSubmitCreate: () => {},
        onSelectTask,
        onRefresh: () => {},
      });
      document.body.replaceChildren(rerenderedList);
      const slowTitleBtn2 = rerenderedList.querySelector<HTMLButtonElement>(`[data-inline-edit-title="${TSK_1}"]`)!;
      slowTitleBtn2.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      expect(rerenderedList.querySelector(`[data-inline-title-input="${TSK_1}"]`)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves board card copy/move actions into card menu, section rename/delete into section menu with impact confirmation, and notes excluded subtasks", () => {
    installHappyDom();
    const i18n = createI18n({ locale: "ja", catalogs: { ja: jaMessages } });
    const host = document.createElement("div");
    document.body.appendChild(host);

    const board = renderBoardView({
      project: makeProject(),
      tasks: [
        makeTask(TSK_1, "Parent task"),
        makeTask(TSK_SUB, "Child task", TSK_1),
      ],
      sections: [makeSection()],
      i18n,
      selectedTaskId: null,
      layout: { groupBy: "section" },
      onSelectTask: () => {},
      onRefresh: () => {},
    });
    host.appendChild(board);

    // Card copy control is inside the popover menu panel, not the visible card meta row
    const meta = board.querySelector(".prood-board-card-meta")!;
    expect(meta.querySelector(".prood-copy-btn")).toBeNull();
    const cardMenuPanel = board.querySelector(`[data-board-card-menu-panel="${TSK_1}"]`)!;
    expect(cardMenuPanel.querySelector(".prood-copy-btn")).not.toBeNull();
    expect(cardMenuPanel.querySelector(`[data-board-move-up="${TSK_1}"]`)).not.toBeNull();

    // Section header uses menu trigger instead of permanent delete X icon
    const head = board.querySelector(".prood-board-column-head")!;
    expect(head.querySelector(`[data-board-section-menu="${SEC_1}"]`)).not.toBeNull();
    expect(head.querySelector(".prood-icon-btn-danger")).toBeNull();

    // Clicking delete opens inline impact confirmation box showing full active task count (including subtasks in section)
    board.querySelector<HTMLButtonElement>(`[data-board-delete-section="${SEC_1}"]`)!.click();
    const confirmBox = host.querySelector(`[data-board-delete-confirm-box="${SEC_1}"]`);
    expect(confirmBox).not.toBeNull();
    expect(confirmBox?.textContent).toContain("Backlog");
    expect(confirmBox?.textContent).toContain("2");

    // When filters are active, delete confirmation warns that hidden tasks are also affected instead of showing a misleading count
    resetBoardViewState();
    const filteredBoard = renderBoardView({
      project: makeProject(),
      tasks: [makeTask(TSK_1, "Parent task")],
      sections: [makeSection()],
      filters: {
        status: STS_TODO,
        assignee: "",
        dueBucket: "",
        completion: "all",
        includeSubtasks: false,
        asOfDate: "",
      },
      i18n,
      selectedTaskId: null,
      layout: { groupBy: "section" },
      onSelectTask: () => {},
      onRefresh: () => {},
    });
    host.appendChild(filteredBoard);
    filteredBoard.querySelector<HTMLButtonElement>(`[data-board-delete-section="${SEC_1}"]`)!.click();
    const filteredConfirmBox = filteredBoard.querySelector(`[data-board-delete-confirm-box="${SEC_1}"]`);
    expect(filteredConfirmBox?.textContent).toContain("Backlog");
    expect(filteredConfirmBox?.textContent).toContain("フィルターで非表示になっているタスクも含め");
    filteredBoard.remove();

    // Subtask excluded note is displayed
    const note = board.querySelector("[data-board-subtask-note]");
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain("サブタスク除く");

    // Board root carries project id and holds shell renders while a board popover menu is open
    expect(board.getAttribute("data-board-project")).toBe(PRJ);
    const liveCardMenuPanel = board.querySelector(`[data-board-card-menu-panel="${TSK_1}"]`)!;
    const resume = vi.fn();
    expect(deferRender(board, "shell", resume)).toBe(false);
    const openEvent = Object.assign(new window.Event("beforetoggle"), { newState: "open" });
    liveCardMenuPanel.dispatchEvent(openEvent);
    expect(deferRender(board, "shell", resume)).toBe(true);
    const closeEvent = Object.assign(new window.Event("beforetoggle"), { newState: "closed" });
    liveCardMenuPanel.dispatchEvent(closeEvent);
    expect(deferRender(board, "shell", resume)).toBe(false);
  });

  it("keeps popover menu hidden until open and defines collapsed task-pane rules safely", () => {
    expect(css).toContain(".prood-board-menu:popover-open");
    expect(css).toContain(
      ".prood-pane-group-body > section:has(> [data-task-pane-similar-tasks]:empty)",
    );
    expect(css).toContain(".prood-pane-group-body > :empty { display: none; }");
    expect(css).toContain(".prood-pane-description[data-pane-desc-empty=\"true\"]");
    expect(css).toContain("@media (hover: hover) and (pointer: fine) and (min-width: 681px)");
    expect(css).toContain('.prood-task-pane[data-composer-expanded="true"] timeline-kit::part(composer)');
    const boardMenuRule = css.match(/\.prood-board-menu\s*\{[^}]*\}/)?.[0] ?? "";
    expect(boardMenuRule).not.toContain("display: flex");

    const descSrc = readFileSync("apps/web/src/task-pane/description-section.ts", "utf8");
    expect(descSrc).toContain("dataset.paneDescEmpty");

    const commentsSrc = readFileSync("apps/web/src/task-pane/comments-section.ts", "utf8");
    expect(commentsSrc).toContain("ensureComposerCollapseSheet");
    expect(commentsSrc).toContain("dataset.composerExpanded");
  });
});
