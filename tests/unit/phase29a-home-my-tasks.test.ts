// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  type HomeSummaryResponse,
  type MyTasksResponse,
  type ProjectDto,
  type TaskDto,
} from "@prood/contracts";
import type { ProjectId, StatusId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createWorkbenchView } from "../../packages/features/workbench/browser/index.js";

const wksId = "wks_00000000000000000000000001" as WorkspaceId;
const prjA = "prj_00000000000000000000000001" as ProjectId;
const prjB = "prj_00000000000000000000000002" as ProjectId;
const prjRo = "prj_00000000000000000000000003" as ProjectId;
const todoId = "sts_00000000000000000000000001" as StatusId;
const userId = "usr_00000000000000000000000001" as UserId;
const bobId = "usr_00000000000000000000000002" as UserId;

function makeProject(id: ProjectId, name: string, myRole: ProjectDto["myRole"]): ProjectDto {
  return {
    id,
    workspaceId: wksId,
    name,
    description: "",
    kind: "general",
    visibility: "workspace",
    myRole,
    statuses: [
      { id: todoId, name: "To Do", category: "todo", position: 0 },
    ],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    version: 1,
  } as ProjectDto;
}

function makeTask(partial: Partial<TaskDto> & { id: TaskPublicId; title: string }): TaskDto {
  return {
    workspaceId: wksId,
    projectId: prjA,
    effectiveProjectId: partial.effectiveProjectId ?? partial.projectId ?? prjA,
    parentTaskId: null,
    statusId: todoId,
    description: "",
    assigneeId: userId,
    assigneeDisplayName: "Me",
    createdBy: userId,
    startOn: null,
    dueOn: null,
    completedAt: null,
    taskKind: "task",
    progress: 0,
    sortOrder: "a0",
    position: 0,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    deletedAt: null,
    ...partial,
  } as TaskDto;
}

const t = (key: string, params?: Record<string, string | number>) => {
  if (!params) return key;
  return `${key}:${JSON.stringify(params)}`;
};

describe("Phase 29 PR-A: Home & My Tasks unit tests", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("renders Home agenda, waiting, project progress, inline composer, and keeps CSP & portfolio hygiene", async () => {
    const projects = [
      makeProject(prjA, "Alpha", "admin"),
      makeProject(prjRo, "ReadOnly", "viewer"),
    ];
    const home: HomeSummaryResponse = {
      contractVersion: CONTRACT_VERSION,
      workspaceId: wksId,
      timezone: "Asia/Tokyo",
      asOfDate: "2026-12-23",
      myTasksDueSoon: [],
      myOverdueTasks: [],
      todayAgenda: [
        {
          kind: "approval_due",
          id: "apr:1",
          taskId: "tsk_00000000000000000000000001" as TaskPublicId,
          projectId: prjA,
          title: "Approve launch",
          date: "2026-12-23",
          dueAt: "2026-12-23T09:00:00.000Z",
        },
        {
          kind: "task_start",
          id: "start:2",
          taskId: "tsk_00000000000000000000000002" as TaskPublicId,
          projectId: prjA,
          title: "Kickoff",
          date: "2026-12-23",
        },
      ],
      myDelegatedTasks: [
        makeTask({
          id: "tsk_00000000000000000000000003" as TaskPublicId,
          title: "Waiting task",
          assigneeId: bobId,
          assigneeDisplayName: "Bob",
          dueOn: "2026-12-20",
        }),
      ],
      myDelegatedCount: 3,
      projectProgress: [
        {
          projectId: prjA,
          totalTasks: 4,
          completedTasks: 2,
          overdueTasks: 1,
          completionPercent: 50,
        },
      ],
      pendingApprovalsForMe: [],
      myRequestedApprovals: [],
      unreadInboxCount: 0,
      recentProjects: projects,
    };

    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (method === "POST" && url.includes(`/projects/${prjA}/tasks`)) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, task: makeTask({ id: "tsk_00000000000000000000000099" as TaskPublicId, title: "Quick task" }) }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(home), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const onOpenTask = vi.fn();
    const view = createWorkbenchView({
      mode: "home",
      workspaceId: wksId,
      userId,
      projects,
      locale: "en",
      t,
      onOpenTask,
      onCreateTask: vi.fn(),
    });
    document.body.append(view.element);

    await vi.waitFor(() => {
      expect(view.element.querySelector("[data-home-agenda]")).not.toBeNull();
    });
    expect(view.element.querySelectorAll("[data-home-agenda-item]")).toHaveLength(2);
    expect(view.element.querySelector("[data-home-waiting-task]")?.textContent).toContain("Bob");
    // L2: section badge displays total delegated count (3), not rendered rows + "more" text (2)
    expect(view.element.querySelector("[data-home-waiting] .prood-section-count")?.textContent).toBe("3");
    expect(view.element.querySelector("[data-project-progress] progress")?.getAttribute("value")).toBe("50");
    expect(view.element.querySelectorAll("[style]")).toHaveLength(0);
    expect(view.element.textContent).not.toMatch(/portfolio|budget|investment/i);

    // H1: composer DOM node & focus survive background refresh/re-render
    const formBefore = view.element.querySelector<HTMLFormElement>("[data-home-composer]")!;
    const titleInput = view.element.querySelector<HTMLInputElement>("[data-home-composer-title]")!;
    const dueInput = view.element.querySelector<HTMLInputElement>("[data-home-composer-due]")!;
    titleInput.focus();
    titleInput.value = "Quick task";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    // M5: clearing due date stays cleared across re-renders
    dueInput.value = "";
    dueInput.dispatchEvent(new Event("change", { bubbles: true }));
    view.refresh();
    await new Promise((r) => setTimeout(r, 20));
    expect(view.element.querySelector("[data-home-composer]")).toBe(formBefore);
    expect(dueInput.value).toBe("");
    expect(document.activeElement).toBe(titleInput);

    // Inline composer submits directly to writable project and excludes viewer-only project
    const select = view.element.querySelector<HTMLSelectElement>("[data-home-composer-project]")!;
    expect([...select.options].map((o) => o.value)).toEqual([prjA]);
    view.element.querySelector<HTMLButtonElement>("[data-home-composer-submit]")!.click();

    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.url.includes(`/projects/${prjA}/tasks`))).toBe(true);
    });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toMatchObject({
      title: "Quick task",
      dueOn: null,
      assigneeId: userId,
    });
    expect((post.body as { idempotencyKey?: string }).idempotencyKey).toBeTruthy();
    view.destroy();
  });

  it("M6: composer reuses idempotencyKey when retrying the same payload after failure", async () => {
    const projects = [makeProject(prjA, "Alpha", "admin")];
    const home: HomeSummaryResponse = {
      contractVersion: CONTRACT_VERSION,
      workspaceId: wksId,
      timezone: "Asia/Tokyo",
      asOfDate: "2026-12-23",
      myTasksDueSoon: [],
      myOverdueTasks: [],
      pendingApprovalsForMe: [],
      myRequestedApprovals: [],
      unreadInboxCount: 0,
      recentProjects: projects,
    };
    const keys: string[] = [];
    let attempt = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).includes("/tasks")) {
        const body = JSON.parse(String(init.body));
        keys.push(body.idempotencyKey);
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", messageKey: "error.generic" } }), { status: 500 });
        }
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, task: makeTask({ id: "tsk_00000000000000000000000099" as TaskPublicId, title: "Retry task" }) }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(home), { status: 200, headers: { "content-type": "application/json" } });
    });

    const view = createWorkbenchView({
      mode: "home",
      workspaceId: wksId,
      userId,
      projects,
      locale: "en",
      t,
      onOpenTask: vi.fn(),
      onCreateTask: vi.fn(),
    });
    document.body.append(view.element);
    await vi.waitFor(() => {
      expect(view.element.querySelector("[data-home-composer]")).not.toBeNull();
    });
    const titleInput = view.element.querySelector<HTMLInputElement>("[data-home-composer-title]")!;
    titleInput.value = "Retry task";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    view.element.querySelector<HTMLButtonElement>("[data-home-composer-submit]")!.click();
    await vi.waitFor(() => {
      expect(keys).toHaveLength(1);
      expect(view.element.querySelector<HTMLButtonElement>("[data-home-composer-submit]")!.disabled).toBe(false);
    });
    view.element.querySelector<HTMLButtonElement>("[data-home-composer-submit]")!.click();
    await vi.waitFor(() => {
      expect(keys).toHaveLength(2);
    });
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    view.destroy();
  });

  it("splits My Tasks due groups into 5 buckets and bulk-reschedules eligible overdue tasks by project", async () => {
    const projects = [
      makeProject(prjA, "Alpha", "admin"),
      makeProject(prjB, "Beta", "member"),
      makeProject(prjRo, "ReadOnly", "viewer"),
    ];
    const myTasks: MyTasksResponse = {
      contractVersion: CONTRACT_VERSION,
      workspaceId: wksId,
      timezone: "Asia/Tokyo",
      asOfDate: "2026-12-23", // Wednesday; thisWeekEnd = Saturday 2026-12-26
      tasks: [
        makeTask({ id: "tsk_00000000000000000000000001" as TaskPublicId, title: "Overdue A", projectId: prjA, dueOn: "2026-12-20", version: 2 }),
        makeTask({ id: "tsk_00000000000000000000000002" as TaskPublicId, title: "Overdue B", projectId: prjB, dueOn: "2026-12-21", version: 3 }),
        makeTask({ id: "tsk_00000000000000000000000009" as TaskPublicId, title: "Overdue Unsaved", projectId: prjA, dueOn: "2026-12-21", version: 4 }),
        makeTask({ id: "tsk_00000000000000000000000003" as TaskPublicId, title: "Overdue RO", projectId: prjRo, dueOn: "2026-12-21" }),
        makeTask({ id: "tsk_00000000000000000000000004" as TaskPublicId, title: "Today Task", dueOn: "2026-12-23" }),
        makeTask({ id: "tsk_00000000000000000000000005" as TaskPublicId, title: "This Week Task", dueOn: "2026-12-25" }),
        makeTask({ id: "tsk_00000000000000000000000006" as TaskPublicId, title: "Later Task", dueOn: "2026-12-30" }),
        makeTask({ id: "tsk_00000000000000000000000007" as TaskPublicId, title: "No Due Task", dueOn: null }),
      ],
    };

    const bulkCalls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/tasks/bulk")) {
        const body = JSON.parse(String(init.body));
        bulkCalls.push({ url, body });
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            operationId: "op_1",
            projectId: prjA,
            action: "shiftSchedule",
            affectedCount: body.taskIds.length,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(myTasks), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const view = createWorkbenchView({
      mode: "my-tasks",
      workspaceId: wksId,
      userId,
      projects,
      locale: "en",
      t,
      onOpenTask: vi.fn(),
      onEditMyTask: vi.fn(),
      hasUnsavedTask: (id) => id === "tsk_00000000000000000000000009",
    });
    document.body.append(view.element);

    await vi.waitFor(() => {
      expect(view.element.querySelectorAll("[data-my-group]")).toHaveLength(5);
    });
    expect(
      [...view.element.querySelectorAll("[data-my-group]")].map((g) => g.getAttribute("data-my-group")),
    ).toEqual(["overdue", "today", "thisWeek", "later", "noDue"]);
    expect(view.element.querySelectorAll("[style]")).toHaveLength(0);

    // L5: reschedule controls live outside <h2>
    const rescheduleBar = view.element.querySelector("[data-my-overdue-reschedule]")!;
    expect(rescheduleBar.closest("h2")).toBeNull();
    // M4: date input has min=asOfDate and empty/past disables Apply
    const dateInput = view.element.querySelector<HTMLInputElement>("[data-my-reschedule-date]")!;
    const applyBtn = view.element.querySelector<HTMLButtonElement>("[data-my-reschedule-apply]")!;
    expect(dateInput.getAttribute("min")).toBe("2026-12-23");
    dateInput.value = "2026-12-20";
    dateInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(applyBtn.disabled).toBe(true);
    dateInput.value = "";
    dateInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(applyBtn.disabled).toBe(true);
    dateInput.value = "2026-12-23";
    dateInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(applyBtn.disabled).toBe(false);

    // Click "Today" bulk reschedule preset
    view.element.querySelector<HTMLButtonElement>('[data-my-reschedule-preset="today"]')!.click();
    await vi.waitFor(() => {
      expect(bulkCalls).toHaveLength(2);
    });
    expect(bulkCalls).toContainEqual({
      url: `/api/v1/projects/${prjA}/tasks/bulk`,
      body: {
        action: "shiftSchedule",
        taskIds: ["tsk_00000000000000000000000001"],
        scheduleShift: {
          dueOn: "2026-12-23",
          expectedVersions: { tsk_00000000000000000000000001: 2 },
        },
      },
    });
    expect(bulkCalls).toContainEqual({
      url: `/api/v1/projects/${prjB}/tasks/bulk`,
      body: {
        action: "shiftSchedule",
        taskIds: ["tsk_00000000000000000000000002"],
        scheduleShift: {
          dueOn: "2026-12-23",
          expectedVersions: { tsk_00000000000000000000000002: 3 },
        },
      },
    });
    expect(bulkCalls.some((c) => c.url.includes(prjRo))).toBe(false);
    view.destroy();
  });
});
