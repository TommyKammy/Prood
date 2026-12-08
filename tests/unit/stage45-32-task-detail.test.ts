import {
  CONTRACT_VERSION,
  type ProjectDto,
  type ProjectSectionDto,
  type TaskDto,
} from "@prood/contracts";
import type {
  ProjectId,
  SectionId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n, TaskPaneController } from "@prood/web";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const wksId = "wks_00000000000000000000000001" as WorkspaceId;
const prjId = "prj_00000000000000000000000001" as ProjectId;
const stsTodo = "sts_00000000000000000000000001" as StatusId;
const stsDone = "sts_00000000000000000000000002" as StatusId;
const secA = "sec_00000000000000000000000001" as SectionId;
const secB = "sec_00000000000000000000000002" as SectionId;
const parentId = "tsk_00000000000000000000000001" as TaskPublicId;
const childId = "tsk_00000000000000000000000002" as TaskPublicId;
const usrId = "usr_00000000000000000000000001" as UserId;

function makeProject(): ProjectDto {
  return {
    id: prjId,
    workspaceId: wksId,
    kind: "development",
    visibility: "workspace",
    name: "Core",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    myRole: "admin",
    devSettings: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    statuses: [
      {
        id: stsTodo,
        projectId: prjId,
        name: "Todo",
        category: "todo",
        position: 0,
      },
      {
        id: stsDone,
        projectId: prjId,
        name: "Done",
        category: "done",
        position: 1,
      },
    ],
  };
}

function makeSections(): ProjectSectionDto[] {
  return [
    {
      id: secB,
      workspaceId: wksId,
      projectId: prjId,
      name: "In Progress",
      sortOrder: "b",
      version: 1,
      createdBy: usrId,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: secA,
      workspaceId: wksId,
      projectId: prjId,
      name: "Backlog",
      sortOrder: "a",
      version: 1,
      createdBy: usrId,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: parentId,
    workspaceId: wksId,
    projectId: prjId,
    effectiveProjectId: prjId,
    sectionId: secA,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    parentTaskId: null,
    issueKey: "COR-1",
    branchName: "feat/cor-1-detail",
    title: "Overhaul Task Detail",
    description: "Initial desc",
    statusId: stsTodo,
    assigneeId: null,
    assigneeDisplayName: null,
    startOn: null,
    dueOn: null,
    completedAt: null,
    position: 0,
    sortOrder: "a",
    taskKind: "task",
    progress: 0,
    approvalStatus: null,
    version: 1,
    createdBy: usrId,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installDom() {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  vi.stubGlobal("MutationObserver", win.MutationObserver);
  return win;
}

describe("Stage 4.5 PR 32: Task Detail overhaul", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("populates section selector sorted by sortOrder, sends sectionId only on change, supports expand, overflow menu, parent crumb & discard", async () => {
    const win = installDom();
    const project = makeProject();
    let sections: ProjectSectionDto[] = [];
    const parentTask = makeTask();
    let currentTask = makeTask({
      id: childId,
      parentTaskId: parentId,
      issueKey: "COR-2",
      branchName: "feat/cor-2-child",
      title: "Child task detail",
    });
    const patchPayloads: Array<Record<string, unknown>> = [];
    const onOpenTask = vi.fn();
    const onCopyCreated = vi.fn();
    const clipboardWrites: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(async (text: string) => {
          clipboardWrites.push(text);
        }),
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${childId}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: currentTask });
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${childId}`) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          patchPayloads.push(payload);
          currentTask = {
            ...currentTask,
            title: String(payload.title ?? currentTask.title),
            sectionId:
              "sectionId" in payload
                ? (payload.sectionId as SectionId | null)
                : currentTask.sectionId,
            version: currentTask.version + 1,
            updatedAt: "2026-12-01T01:00:00.000Z",
          };
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: currentTask });
        }
        if (method === "POST" && url.pathname === `/api/v1/tasks/${childId}/copy`) {
          const copied = makeTask({
            id: "tsk_00000000000000000000000003" as TaskPublicId,
            title: `${currentTask.title} (copy)`,
          });
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: copied }, 201);
        }
        if (method === "GET" && url.pathname === `/api/v1/projects/${project.id}/tasks`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            tasks: [parentTask, currentTask],
          });
        }
        if (method === "GET" && url.pathname === `/api/v1/projects/${project.id}/members`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (method === "GET" && url.pathname === `/api/v1/tasks/${childId}/attachments`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, attachments: [] });
        }
        if (method === "GET" && url.pathname === `/api/v1/tasks/${childId}/dependencies`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            blockers: [],
            blocking: [],
          });
        }
        if (method === "GET" && url.pathname === `/api/v1/tasks/${childId}/approvals`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.pathname === `/api/v1/tasks/${childId}/due-change-requests`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.pathname === `/api/v1/tasks/${childId}/timeline`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            page: {
              scope: {
                tenantId: wksId,
                subject: { type: "task", id: childId },
              },
              viewId: "view_001",
              accessVersion: "v1:prj:admin:m:d0:0",
              entries: [],
              nextCursor: null,
              capabilities: {
                commentAudiences: ["participants"],
                maxCommentBytes: 16384,
              },
            },
          });
        }
        return jsonRes({}, 404);
      }),
    );

    const pane = new TaskPaneController({
      taskId: childId,
      project,
      projects: [project],
      getTasks: () => [parentTask, currentTask],
      getSections: () => sections,
      i18n: createI18n(),
      canWrite: true,
      currentUserId: usrId,
      onClose: vi.fn(),
      onTaskSaved: vi.fn(),
      onTaskDeleted: vi.fn(),
      onOpenTask,
      onCopyCreated,
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);

    await vi.waitFor(() => {
      expect(
        pane.element.querySelector("[data-task-pane-section]"),
      ).not.toBeNull();
    });

    // Late-loaded sections populate via refreshSections() sorted by sortOrder ("a" -> "b").
    sections = makeSections();
    pane.refreshSections();
    const sectionSelect = pane.element.querySelector<HTMLSelectElement>(
      "[data-task-pane-section]",
    )!;
    const optValues = Array.from(sectionSelect.options).map((o) => o.value);
    expect(optValues).toEqual(["", secA, secB]);
    expect(sectionSelect.value).toBe(secA);

    // Parent breadcrumb navigates back to parent task.
    const parentCrumb = pane.element.querySelector<HTMLButtonElement>(
      `[data-task-pane-parent-crumb="${parentId}"]`,
    )!;
    expect(parentCrumb.textContent).toContain("COR-1 Overhaul Task Detail");
    parentCrumb.click();
    expect(onOpenTask).toHaveBeenCalledWith(parentId);

    // Full-screen toggle sets class & aria-pressed.
    const expandBtn = pane.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-expand]",
    )!;
    expect(expandBtn.getAttribute("aria-pressed")).toBe("false");
    expandBtn.click();
    expect(pane.element.classList.contains("is-expanded")).toBe(true);
    expect(expandBtn.getAttribute("aria-pressed")).toBe("true");
    expandBtn.click();
    expect(pane.element.classList.contains("is-expanded")).toBe(false);

    // Edit title -> dirty indicator & discard bar appear -> discard reverts clean state.
    const titleInput = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-title]",
    )!;
    expect(
      pane.element
        .querySelector("[data-task-pane-dirty-bar]")
        ?.getAttribute("data-dirty"),
    ).toBe("false");
    titleInput.value = "Temporary unsaved edit";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(true);
    expect(
      pane.element
        .querySelector("[data-task-pane-dirty-bar]")
        ?.getAttribute("data-dirty"),
    ).toBe("true");
    const discardBtn = pane.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-discard]",
    )!;
    expect(discardBtn.hidden).toBe(false);
    discardBtn.click();
    expect(pane.hasUnsavedChanges()).toBe(false);
    expect(
      pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
    ).toBe("Child task detail");

    // Save with unchanged section omits sectionId from PATCH; changing section sends sectionId.
    const freshTitle = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-title]",
    )!;
    freshTitle.value = "Updated title only";
    freshTitle.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    pane.element.querySelector<HTMLButtonElement>("[data-task-pane-save]")!.click();
    await vi.waitFor(() => {
      expect(patchPayloads.length).toBe(1);
      expect(
        pane.element.querySelector("[data-task-pane-version]")?.textContent,
      ).toContain("2");
    });
    expect("sectionId" in patchPayloads[0]!).toBe(false);

    const nextSectionSelect = pane.element.querySelector<HTMLSelectElement>(
      "[data-task-pane-section]",
    )!;
    nextSectionSelect.value = secB;
    nextSectionSelect.dispatchEvent(
      new win.Event("change", { bubbles: true }) as unknown as Event,
    );
    pane.element.querySelector<HTMLButtonElement>("[data-task-pane-save]")!.click();
    await vi.waitFor(() => {
      expect(patchPayloads.length).toBe(2);
      expect(
        pane.element.querySelector("[data-task-pane-version]")?.textContent,
      ).toContain("3");
    });
    expect(patchPayloads[1]!.sectionId).toBe(secB);

    // Overflow menu: open, copy branch name, close with Escape cleanly, and copy task.
    const moreBtn = pane.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-more]",
    )!;
    moreBtn.click();
    expect(moreBtn.getAttribute("aria-expanded")).toBe("true");
    expect(
      pane.element.querySelector<HTMLElement>("[data-task-pane-more-menu]")?.hidden,
    ).toBe(false);

    const copyBranchItem = pane.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-more-copy-branch]",
    )!;
    copyBranchItem.click();
    await vi.waitFor(() => {
      expect(clipboardWrites).toContain("feat/cor-2-child");
      expect(
        pane.element.querySelector("[data-task-pane-banners]")?.textContent,
      ).toContain("Branch name copied.");
    });
    expect(
      pane.element.querySelector<HTMLElement>("[data-task-pane-more-menu]")?.hidden,
    ).toBe(true);

    // Failed clipboard write reports copy failure instead of copied success.
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
    });
    moreBtn.click();
    pane.element
      .querySelector<HTMLButtonElement>("[data-task-pane-more-copy-branch]")!
      .click();
    await vi.waitFor(() => {
      const text =
        pane.element.querySelector("[data-task-pane-banners]")?.textContent ??
        "";
      expect(text).toContain("Copy failed");
      expect(text).not.toContain("Branch name copied.");
    });

    // Open menu and press Escape -> closes menu and stops propagation.
    moreBtn.click();
    let bubbledToDoc = false;
    win.document.addEventListener("keydown", () => {
      bubbledToDoc = true;
    });
    win.document.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }) as never,
    );
    expect(
      pane.element.querySelector<HTMLElement>("[data-task-pane-more-menu]")?.hidden,
    ).toBe(true);
    expect(bubbledToDoc).toBe(false);

    pane.destroy();
  });

  it("loads sections for a task's effective project when opened across projects", async () => {
    const win = installDom();
    const activeProject = makeProject();
    const otherPrjId = "prj_00000000000000000000000002" as ProjectId;
    const otherProject: ProjectDto = {
      ...activeProject,
      id: otherPrjId,
      name: "Other Project",
    };
    const remoteSec = "sec_00000000000000000000000009" as SectionId;
    const remoteTask = makeTask({
      id: "tsk_00000000000000000000000009" as TaskPublicId,
      projectId: otherPrjId,
      effectiveProjectId: otherPrjId,
      sectionId: remoteSec,
      title: "Cross-project Inbox task",
    });
    const remoteSec2 = "sec_00000000000000000000000010" as SectionId;
    const sectionsCache = new Map<ProjectId, ProjectSectionDto[]>();
    let failSectionsLoad = true;
    let includeSecondSection = false;
    const loadSections = vi.fn(async (pid: ProjectId) => {
      if (pid !== otherPrjId) return [];
      if (failSectionsLoad) {
        throw new Error("Transient section fetch failure");
      }
      const list: ProjectSectionDto[] = [
        {
          id: remoteSec,
          workspaceId: wksId,
          projectId: otherPrjId,
          name: "Remote Sprint",
          sortOrder: "a",
          version: 1,
          createdBy: usrId,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        ...(includeSecondSection
          ? [
              {
                id: remoteSec2,
                workspaceId: wksId,
                projectId: otherPrjId,
                name: "Remote QA",
                sortOrder: "b",
                version: 1,
                createdBy: usrId,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ]
          : []),
      ];
      sectionsCache.set(pid, list);
      return list;
    });

    let failReload = false;
    let taskGets = 0;
    let conflictOnPatch = true;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === `/api/v1/tasks/${remoteTask.id}`) {
          taskGets += 1;
          if (failReload) {
            return jsonRes({ error: { code: "INTERNAL_ERROR" } }, 500);
          }
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task:
              taskGets === 1
                ? remoteTask
                : { ...remoteTask, title: "Server Latest", version: 2 },
          });
        }
        if (method === "PATCH" && url.pathname === `/api/v1/tasks/${remoteTask.id}`) {
          if (conflictOnPatch) {
            return jsonRes(
              {
                error: {
                  code: "VERSION_CONFLICT",
                  messageKey: "error.versionConflict",
                  details: { currentVersion: 2 },
                },
              },
              409,
            );
          }
          return jsonRes({ contractVersion: CONTRACT_VERSION, task: remoteTask });
        }
        if (url.pathname === `/api/v1/projects/${otherPrjId}/tasks`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [remoteTask] });
        }
        if (url.pathname === `/api/v1/projects/${otherPrjId}/members`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (url.pathname === `/api/v1/tasks/${remoteTask.id}/attachments`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, attachments: [] });
        }
        if (url.pathname === `/api/v1/tasks/${remoteTask.id}/dependencies`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            blockers: [],
            blocking: [],
          });
        }
        if (url.pathname === `/api/v1/tasks/${remoteTask.id}/approvals`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.pathname === `/api/v1/tasks/${remoteTask.id}/due-change-requests`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.pathname === `/api/v1/tasks/${remoteTask.id}/timeline`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            page: {
              scope: {
                tenantId: wksId,
                subject: { type: "task", id: remoteTask.id },
              },
              viewId: "view_001",
              accessVersion: "v1:prj:admin:m:d0:0",
              entries: [],
              nextCursor: null,
              capabilities: {
                commentAudiences: ["participants"],
                maxCommentBytes: 16384,
              },
            },
          });
        }
        return jsonRes({}, 404);
      }),
    );

    const pane = new TaskPaneController({
      taskId: remoteTask.id,
      project: activeProject,
      projects: [activeProject, otherProject],
      getSections: (pid) => sectionsCache.get(pid) ?? [],
      loadSections,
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
    (win.document as unknown as Document).body.appendChild(pane.element);

    await vi.waitFor(() => {
      const sel = pane.element.querySelector<HTMLSelectElement>(
        "[data-task-pane-section]",
      );
      expect(loadSections).toHaveBeenCalledTimes(1);
      expect(loadSections).toHaveBeenCalledWith(otherPrjId, false);
      expect(sel?.options.length).toBe(2);
      expect(sel?.options[1]?.textContent).toBe(remoteSec);
    });

    // Recovering from the failure lets focusing the selector retry without reopening.
    failSectionsLoad = false;
    pane.element
      .querySelector<HTMLSelectElement>("[data-task-pane-section]")!
      .dispatchEvent(new win.Event("focus") as unknown as Event);
    await vi.waitFor(() => {
      const sel = pane.element.querySelector<HTMLSelectElement>(
        "[data-task-pane-section]",
      );
      expect(loadSections).toHaveBeenCalledTimes(2);
      expect(loadSections).toHaveBeenLastCalledWith(otherPrjId, false);
      expect(sel?.options.length).toBe(2);
      expect(sel?.options[1]?.textContent).toBe("Remote Sprint");
      expect(sel?.value).toBe(remoteSec);
    });

    // Section SSE invalidation forces reload for effective project.
    includeSecondSection = true;
    sectionsCache.delete(otherPrjId);
    pane.refreshSections(true);
    await vi.waitFor(() => {
      const sel = pane.element.querySelector<HTMLSelectElement>(
        "[data-task-pane-section]",
      );
      expect(loadSections).toHaveBeenCalledWith(otherPrjId, true);
      expect(sel?.options.length).toBe(3);
      expect(sel?.options[2]?.textContent).toBe("Remote QA");
    });

    // After a 409 conflict, clicking Discard keeps draftDirty=true if reload fails,
    // and clears it once a subsequent reload succeeds.
    const titleInput = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-title]",
    )!;
    titleInput.value = "Conflicting local draft";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    pane.element.querySelector<HTMLButtonElement>("[data-task-pane-save]")!.click();
    await vi.waitFor(() => {
      expect(
        pane.element.querySelector("[data-task-pane-conflict]"),
      ).not.toBeNull();
    });

    failReload = true;
    pane.element
      .querySelector<HTMLButtonElement>("[data-task-pane-discard]")!
      .click();
    await vi.waitFor(() => {
      expect(
        pane.element.querySelector("[data-task-pane-banners]")?.textContent,
      ).toContain("Unable to load");
    });
    expect(pane.hasUnsavedChanges()).toBe(true);
    expect(
      pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
    ).toBe("Conflicting local draft");

    failReload = false;
    pane.element
      .querySelector<HTMLButtonElement>("[data-task-pane-discard]")!
      .click();
    await vi.waitFor(() => {
      expect(pane.hasUnsavedChanges()).toBe(false);
      expect(
        pane.element.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
      ).toBe("Server Latest");
    });

    pane.destroy();
  });
});
