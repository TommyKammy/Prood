import {
  CONTRACT_VERSION,
  type DueChangeRequestDto,
  type ProjectDto,
  type TaskApprovalDto,
  type TaskDto,
} from "@prood/contracts";
import type {
  ProjectId,
  StatusId,
  TaskApprovalId,
  TaskCommentId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  applyTaskPaneConflictState,
  applyTaskPaneRealtimeState,
  createI18n,
  initialTaskPaneState,
  TaskPaneController,
} from "@prood/web";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const wksId = "wks_00000000000000000000000001" as WorkspaceId;
const prjId = "prj_00000000000000000000000001" as ProjectId;
const stsId = "sts_00000000000000000000000001" as StatusId;
const tskId = "tsk_00000000000000000000000001" as TaskPublicId;
const usrId = "usr_00000000000000000000000001" as UserId;
const aprId = "apr_00000000000000000000000001" as TaskApprovalId;
const cmtId = "cmt_00000000000000000000000001" as TaskCommentId;

function makeProject(): ProjectDto {
  return {
    id: prjId,
    workspaceId: wksId,
    kind: "general",
    visibility: "workspace",
    name: "Alpha",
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
        id: stsId,
        projectId: prjId,
        name: "Todo",
        category: "todo",
        position: 0,
      },
    ],
  };
}

function makeTask(): TaskDto {
  return {
    id: tskId,
    workspaceId: wksId,
    projectId: prjId,
    effectiveProjectId: prjId,
    sectionId: null,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    parentTaskId: null,
    issueKey: "ALP-1",
    branchName: null,
    title: "Refactor TaskPane",
    description: "",
    statusId: stsId,
    assigneeId: null,
    assigneeDisplayName: null,
    startOn: null,
    dueOn: "2027-01-31",
    completedAt: null,
    position: 0,
    sortOrder: "a",
    taskKind: "task",
    progress: 0,
    approvalStatus: "pending",
    version: 1,
    createdBy: usrId,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeApproval(): TaskApprovalDto {
  return {
    id: aprId,
    taskId: tskId,
    workspaceId: wksId,
    status: "pending",
    approverUserId: usrId,
    approverDisplayName: "Alice",
    requestedBy: usrId,
    requestedByDisplayName: "Alice",
    requestNote: "Please review",
    decisionNote: "",
    decidedBy: null,
    decidedByDisplayName: null,
    decidedAt: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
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

describe("Refactor-3: TaskPane sections split guards", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("preserves public pure state helpers exported from @prood/web", () => {
    const task = makeTask();
    const initial = initialTaskPaneState(task);
    expect(initial.baseVersion).toBe(1);
    expect(initial.isDirty).toBe(false);

    const updated = applyTaskPaneRealtimeState(
      initial,
      {
        eventType: "task.updated",
        taskId: task.id,
        task: { ...task, title: "Updated", version: 2 },
      },
      task.id,
    );
    expect(updated.task.title).toBe("Updated");
    expect(updated.baseVersion).toBe(2);

    const conflicted = applyTaskPaneConflictState(
      { ...initial, isDirty: true },
      5,
    );
    expect(conflicted.conflictCurrentVersion).toBe(5);
    expect(conflicted.isDirty).toBe(true);
  });

  it("submits a due change only once on consecutive clicks and reuses its key after response loss", async () => {
    const win = installDom();
    const task = makeTask();
    const project = makeProject();
    const sent: Array<{ requestedDueOn: string; idempotencyKey: string }> = [];
    let release!: () => void;
    const firstResponse = new Promise<void>(resolve => { release = resolve; });
    const request: DueChangeRequestDto = {
      operationId: "opr_00000000000000000000000001" as DueChangeRequestDto["operationId"],
      taskRef: task.id, requestedDueOn: "2027-04-08", previousDueOn: task.dueOn,
      status: "pending", requesterUserId: usrId, approvalRequestId: null,
      calendar: { status: "pending" },
      createdAt: task.createdAt, updatedAt: task.updatedAt,
    };
    const closed: DueChangeRequestDto = { ...request, status: "canceled" };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), win.location.href).pathname;
      if (path === `/api/v1/tasks/${task.id}`) return jsonRes({ contractVersion: CONTRACT_VERSION, task });
      if (path.endsWith("/due-change-requests")) {
        if (init?.method === "POST") {
          sent.push(JSON.parse(String(init.body)));
          if (sent.length === 1) {
            await firstResponse;
            throw new Error("offline");
          }
          return jsonRes({ request });
        }
        return jsonRes({ items: sent.length >= 2 ? [closed] : [] });
      }
      return jsonRes({}, 404);
    });
    const pane = new TaskPaneController({
      taskId: task.id, project, projects: [project], i18n: createI18n(), canWrite: true,
      currentUserId: usrId, onClose: vi.fn(), onTaskSaved: vi.fn(), onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(), onCopyCreated: vi.fn(), onSubtaskCreated: vi.fn(),
    });
    try {
      (win.document as unknown as Document).body.appendChild(pane.element);
      const button = (name: string) => pane.element.querySelector<HTMLButtonElement>(`[data-due-change-${name}]`)!;
      await vi.waitFor(() => expect(button("open")).toBeTruthy());
      const submitNew = () => {
        button("open").click();
        const date = pane.element.querySelector<HTMLInputElement>("[data-due-change-date]")!;
        date.value = request.requestedDueOn;
        date.dispatchEvent(new Event("input", { bubbles: true }));
        button("submit").click();
      };
      submitNew();
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(button("submit").disabled).toBe(true);
      // Re-render replaces the form. Exercise the current handler even if the button is disabled.
      button("submit").click();
      pane.element.querySelector("[data-due-change-form]")!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      release();
      await vi.waitFor(() => expect(button("submit").disabled).toBe(false));
      expect(sent).toHaveLength(1);
      expect(sent[0]!.requestedDueOn).toBe(request.requestedDueOn);
      expect(sent[0]!.idempotencyKey).toBeTruthy();
      button("submit").click();
      await vi.waitFor(() => expect(pane.element.querySelector('[data-due-change-status="canceled"]')).toBeTruthy());
      expect(sent).toHaveLength(2);
      expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
      submitNew();
      await vi.waitFor(() => expect(button("open")).toBeTruthy());
      expect(sent).toHaveLength(3);
      expect(sent[2]!.idempotencyKey).toBeTruthy();
      expect(sent[2]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
    } finally {
      release();
      pane.destroy();
    }
  });

  it("tracks hasUnsavedChanges across subtask, approval, and comment sections and stops polling on destroy", async () => {
    const win = installDom();
    const project = makeProject();
    const task = makeTask();
    let dueChangeGets = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === `/api/v1/tasks/${task.id}`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, task });
        }
        if (url.pathname === `/api/v1/projects/${project.id}/tasks`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, tasks: [task] });
        }
        if (url.pathname === `/api/v1/projects/${project.id}/members`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            members: [
              {
                userId: usrId,
                displayName: "Alice",
                email: "alice@example.com",
                effectiveRole: "admin",
                assignable: true,
              },
            ],
          });
        }
        if (url.pathname === `/api/v1/tasks/${task.id}/attachments`) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, attachments: [] });
        }
        if (url.pathname === `/api/v1/tasks/${task.id}/dependencies`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            blockers: [],
            blocking: [],
          });
        }
        if (url.pathname === `/api/v1/tasks/${task.id}/approvals`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            approvals: [makeApproval()],
          });
        }
        if (url.pathname === `/api/v1/tasks/${task.id}/due-change-requests`) {
          dueChangeGets += 1;
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            items: [
              {
                operationId: "opr_00000000000000000000000001",
                taskRef: task.id,
                requestedDueOn: "2027-02-15",
                previousDueOn: "2027-01-31",
                status: "pending",
                calendar: { status: "pending" },
                approvalRequestId: aprId,
                requesterUserId: usrId,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ],
          });
        }
        if (url.pathname === `/api/v1/tasks/${task.id}/timeline`) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            page: {
              scope: {
                tenantId: wksId,
                subject: { type: "task", id: task.id },
              },
              viewId: "view_001",
              accessVersion: "v1:prj:admin:m:d0:0",
              entries: [
                {
                  schemaVersion: 1,
                  id: cmtId,
                  scope: {
                    tenantId: wksId,
                    subject: { type: "task", id: task.id },
                  },
                  projectionVersion: 1,
                  family: "comment",
                  eventType: "comment.created",
                  recordedAt: "2026-12-01T00:00:00.000Z",
                  audience: "participants",
                  actor: { kind: "user", id: usrId, label: "Alice" },
                  summary: "Original comment",
                  source: { name: "prood.comments" },
                  contentState: "visible",
                  content: {
                    kind: "comment",
                    body: { format: "plain", text: "Original comment" },
                  },
                },
              ],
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
      taskId: task.id,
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
    (win.document as unknown as Document).body.appendChild(pane.element);

    await vi.waitFor(() => {
      expect(
        pane.element.querySelector("[data-task-pane-subtask-title]"),
      ).not.toBeNull();
      expect(
        pane.element.querySelector("[data-task-pane-approval-note]"),
      ).not.toBeNull();
      expect(
        pane.element.querySelector(`[data-task-pane-approval-decision-note="${aprId}"]`),
      ).not.toBeNull();
      expect(
        pane.element.querySelector('[data-due-change-status="pending"]'),
      ).not.toBeNull();
    });

    expect(pane.hasUnsavedChanges()).toBe(false);

    // 1. Subtask title draft marks pane dirty, clearing restores clean.
    const subtaskInput = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-subtask-title]",
    )!;
    subtaskInput.value = "Follow-up subtask";
    subtaskInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(true);
    subtaskInput.value = "   ";
    subtaskInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(false);

    // 2. Approval request note draft marks pane dirty, clearing restores clean.
    const approvalNote = pane.element.querySelector<HTMLTextAreaElement>(
      "[data-task-pane-approval-note]",
    )!;
    approvalNote.value = "Ready for review";
    approvalNote.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(true);
    approvalNote.value = "";
    approvalNote.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(false);

    // 3. Approval decision note draft marks pane dirty, clearing restores clean.
    const decisionNote = pane.element.querySelector<HTMLInputElement>(
      `[data-task-pane-approval-decision-note="${aprId}"]`,
    )!;
    decisionNote.value = "Looks good";
    decisionNote.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(true);
    decisionNote.value = "";
    decisionNote.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(false);

    // 4. Destroy cancels due-change polling timer (fake timers advance past 3s with no extra GET).
    const countBeforeDestroy = dueChangeGets;
    vi.useFakeTimers();
    pane.destroy();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(dueChangeGets).toBe(countBeforeDestroy);
  });
});
