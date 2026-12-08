import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import type { TaskDto } from "@prood/contracts";
import type {
  ProjectId,
  ProjectViewTabId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  hasAuthorityChanged,
  WorkspaceGenerationGuard,
  type AuthoritySnapshot,
} from "../../apps/web/src/workspace/generation-guard.js";
import {
  buildSyncedUrlHref,
  DEFAULT_TASK_FILTERS,
  getSpecialRouteKind,
  hasActiveTaskFilters,
  parseRouteState,
  sameTaskFilters,
} from "../../apps/web/src/workspace/routing.js";
import {
  handleWorkspaceKeydown,
  type WorkspaceShortcutContext,
} from "../../apps/web/src/workspace/shortcuts.js";

describe("Stage 4.5 Refactor-2: WorkspaceGenerationGuard (UI-01 / AC-34)", () => {
  it("tracks session, workspace, project, authority, and op scopes across invalidations", () => {
    const guard = new WorkspaceGenerationGuard();
    const sessTok = guard.begin("workspaceData", "session");
    const wsTok = guard.begin("projectData", "workspace");
    const wsAuthTok = guard.begin("createProject", "workspaceAuthority");
    const wsSaveTok = guard.begin(
      "workspaceSettingsSave",
      "workspaceAuthority",
    );
    const prjTok = guard.begin("viewTabsLoad", "project");
    const authTok = guard.begin("createTask", "authority");

    expect(guard.isCurrent(sessTok)).toBe(true);
    expect(guard.isCurrent(wsTok)).toBe(true);
    expect(guard.isCurrent(wsAuthTok)).toBe(true);
    expect(guard.isCurrent(wsSaveTok)).toBe(true);
    expect(guard.isCurrent(prjTok)).toBe(true);
    expect(guard.isCurrent(authTok)).toBe(true);

    // Project invalidation kills project/authority tokens & project mutations,
    // while preserving session and workspaceAuthority mutations (createProject / workspaceSettingsSave)
    guard.invalidateProject();
    expect(guard.isCurrent(sessTok)).toBe(true);
    expect(guard.isCurrent(wsTok)).toBe(false);
    expect(guard.isCurrent(wsAuthTok)).toBe(true);
    expect(guard.isCurrent(wsSaveTok)).toBe(true);
    expect(guard.isCurrent(prjTok)).toBe(false);
    expect(guard.isCurrent(authTok)).toBe(false);

    const wsTok2 = guard.begin("projectData", "workspace");
    guard.invalidateWorkspace();
    expect(guard.isCurrent(wsTok2)).toBe(false);
    expect(guard.isCurrent(wsAuthTok)).toBe(false);
    expect(guard.isCurrent(wsSaveTok)).toBe(false);
    expect(guard.isCurrent(sessTok)).toBe(false);

    const sessTok2 = guard.begin("workspaceData", "session");
    guard.invalidateSession();
    expect(guard.isCurrent(sessTok2)).toBe(false);
  });

  it("ignores initial baseline authority load and invalidates on role/user shift or sign-out", () => {
    const base: AuthoritySnapshot = {
      userId: "usr_1",
      workspaceId: "wks_1",
      workspaceRole: "member",
      projectId: "prj_1",
      projectRole: "member",
    };
    expect(hasAuthorityChanged(null, base)).toBe(false);
    expect(hasAuthorityChanged(base, base)).toBe(false);
    expect(
      hasAuthorityChanged(base, { ...base, workspaceRole: "viewer" }),
    ).toBe(true);
    expect(
      hasAuthorityChanged(base, { ...base, projectRole: "viewer" }),
    ).toBe(true);
    expect(
      hasAuthorityChanged(base, { ...base, userId: "usr_2" }),
    ).toBe(true);
    expect(hasAuthorityChanged(base, null)).toBe(true);

    const guard = new WorkspaceGenerationGuard();
    expect(guard.syncAuthority(base)).toBe(false);

    const pendingCreate = guard.begin("createTask", "authority");
    const pendingProjLoad = guard.begin("projectData", "project");
    expect(guard.syncAuthority({ ...base, projectRole: "viewer" })).toBe(true);
    expect(guard.isCurrent(pendingCreate)).toBe(false);
    expect(guard.isCurrent(pendingProjLoad)).toBe(true);
  });
});

describe("Stage 4.5 Refactor-2: Workspace routing & filters", () => {
  it("parses and round-trips route parameters and filters deterministically", () => {
    const parsed = parseRouteState({
      pathname: "/automation/studio",
      search:
        "?workspace=wks_01&project=prj_01&viewTab=vtb_00000000000000000000000001&task=tsk_00000000000000000000000001&status=none,sts_00000000000000000000000001&assignee=me,unassigned&dueBucket=today&completion=incomplete&includeSubtasks=false&asOfDate=2026-12-07",
    });

    expect(parsed.workspaceId).toBe("wks_01");
    expect(parsed.projectId).toBe("prj_01");
    expect(parsed.view).toBe("automation");
    expect(parsed.explicitView).toBe(true);
    expect(parsed.customViewTabId).toBe("vtb_00000000000000000000000001");
    expect(parsed.taskId).toBe("tsk_00000000000000000000000001");
    expect(hasActiveTaskFilters(parsed.filters)).toBe(true);
    expect(sameTaskFilters(parsed.filters, DEFAULT_TASK_FILTERS)).toBe(false);
    expect(parsed.filters).toEqual({
      status: "none,sts_00000000000000000000000001",
      assignee: "me,unassigned",
      dueBucket: "today",
      completion: "incomplete",
      includeSubtasks: false,
      asOfDate: "2026-12-07",
    });

    const href = buildSyncedUrlHref(
      { pathname: "/", search: "?keep=1" },
      {
        workspaceId: "wks_01" as WorkspaceId,
        projectId: "prj_01" as ProjectId,
        view: "list",
        customViewTabId: "vtb_00000000000000000000000001" as ProjectViewTabId,
        taskId: "tsk_00000000000000000000000001" as TaskPublicId,
        filters: parsed.filters,
      },
    );
    expect(href).toContain("keep=1");
    expect(href).toContain("includeSubtasks=false");
    expect(href).toContain("asOfDate=2026-12-07");

    expect(getSpecialRouteKind("/oauth/consent/")).toBe("consent");
    expect(getSpecialRouteKind("/invite")).toBe("invite");
    expect(getSpecialRouteKind("/")).toBe("");
  });
});

describe("Stage 4.5 Refactor-2: Workspace global shortcuts", () => {
  const sampleTask: TaskDto = {
    id: "tsk_00000000000000000000000001" as TaskPublicId,
    version: 1,
    workspaceId: "wks_00000000000000000000000001" as WorkspaceId,
    projectId: "prj_00000000000000000000000001" as ProjectId,
    effectiveProjectId: "prj_00000000000000000000000001" as ProjectId,
    parentTaskId: null,
    statusId: "sts_00000000000000000000000001" as StatusId,
    sectionId: null,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    issueKey: null,
    branchName: null,
    title: "Shortcut Target",
    description: "",
    assigneeId: null,
    createdBy: "usr_00000000000000000000000001" as UserId,
    startOn: null,
    dueOn: null,
    completedAt: null,
    position: 0,
    sortOrder: "a0",
    taskKind: "task",
    progress: 0,
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
  };

  function makeContext(
    overrides: Partial<
      Omit<
        WorkspaceShortcutContext,
        | "openSearch"
        | "closeTaskPane"
        | "switchView"
        | "moveTaskSelection"
        | "openTaskPane"
      >
    > = {},
  ) {
    return {
      isAuthenticated: true,
      isSpecialRoute: false,
      hasActiveWorkspace: true,
      hasVisibleTaskPane: false,
      hasTaskPane: false,
      activeTaskId: sampleTask.id,
      getNavigableTasks: () => [sampleTask],
      openSearch: vi.fn(),
      closeTaskPane: vi.fn(),
      switchView: vi.fn(),
      moveTaskSelection: vi.fn(),
      openTaskPane: vi.fn(),
      ...overrides,
    };
  }

  it("suppresses shortcuts during IME composition and dispatches valid shortcuts", () => {
    const win = new Window();
    const ctx = makeContext();

    // IME composing -> ignored
    const imeEvent = new win.KeyboardEvent("keydown", {
      key: "b",
      isComposing: true,
      cancelable: true,
    }) as unknown as KeyboardEvent;
    handleWorkspaceKeydown(imeEvent, ctx);
    expect(ctx.switchView).not.toHaveBeenCalled();

    // Plain 'b' -> switches to board
    const boardEvent = new win.KeyboardEvent("keydown", {
      key: "b",
      cancelable: true,
    }) as unknown as KeyboardEvent;
    handleWorkspaceKeydown(boardEvent, ctx);
    expect(ctx.switchView).toHaveBeenCalledWith("board");

    // Cmd/Ctrl+K -> opens search
    const searchEvent = new win.KeyboardEvent("keydown", {
      key: "k",
      metaKey: true,
      cancelable: true,
    }) as unknown as KeyboardEvent;
    handleWorkspaceKeydown(searchEvent, ctx);
    expect(ctx.openSearch).toHaveBeenCalledTimes(1);

    // Enter with activeTaskId -> opens task pane
    const enterEvent = new win.KeyboardEvent("keydown", {
      key: "Enter",
      cancelable: true,
    }) as unknown as KeyboardEvent;
    handleWorkspaceKeydown(enterEvent, ctx);
    expect(ctx.openTaskPane).toHaveBeenCalledWith(sampleTask.id);

    // Escape with visible task pane -> closes task pane
    const ctxOpenPane = makeContext({
      hasVisibleTaskPane: true,
      hasTaskPane: true,
    });
    const escEvent = new win.KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    }) as unknown as KeyboardEvent;
    handleWorkspaceKeydown(escEvent, ctxOpenPane);
    expect(ctxOpenPane.closeTaskPane).toHaveBeenCalledTimes(1);
  });
});
