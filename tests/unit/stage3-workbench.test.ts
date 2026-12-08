import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  type HomeSummaryResponse,
  type InboxListResponse,
  type MyTasksResponse,
  type ProjectDto,
  type TaskApprovalDto,
  type TaskCommentDto,
  type TaskDto,
  type TrashListResponse,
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
import { createI18n, TaskPaneController } from "@prood/web";
import { createWorkbenchView } from "@prood/feature-workbench/browser";
import {
  destroyWorkbenchView,
  ensureWorkbenchFeature,
  renderWorkbenchView,
} from "../../apps/web/src/workbench-view.js";
import { createShellRealtimeController } from "../../apps/web/src/realtime.js";

const wksId = "wks_00000000000000000000000000" as WorkspaceId;
const prjId = "prj_00000000000000000000000000" as ProjectId;
const stsId = "sts_00000000000000000000000000" as StatusId;
const taskId = "tsk_00000000000000000000000000" as TaskPublicId;
const usrId = "usr_00000000000000000000000000" as UserId;

function task(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: taskId,
    version: 1,
    workspaceId: wksId,
    projectId: prjId,
    effectiveProjectId: prjId,
    parentTaskId: null,
    statusId: stsId,
    sectionId: null,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    issueKey: "PRD-1",
    branchName: null,
    title: "Ship collaboration",
    description: "",
    assigneeId: usrId,
    createdBy: usrId,
    startOn: null,
    dueOn: "2026-12-01",
    completedAt: null,
    position: 0,
    sortOrder: "a",
    taskKind: "task",
    progress: 0,
    approvalStatus: "pending",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    ...overrides,
  };
}

function project(): ProjectDto {
  return {
    id: prjId,
    workspaceId: wksId,
    kind: "general",
    visibility: "workspace",
    name: "Core",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    statuses: [
      {
        id: stsId,
        projectId: prjId,
        name: "To Do",
        category: "todo",
        position: 0,
      },
    ],
    devSettings: null,
    myRole: "member",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

function approval(overrides: Partial<TaskApprovalDto> = {}): TaskApprovalDto {
  return {
    id: "apr_00000000000000000000000000" as TaskApprovalId,
    workspaceId: wksId,
    taskId,
    requestedBy: usrId,
    requestedByDisplayName: "Alice",
    approverUserId: null,
    approverDisplayName: null,
    status: "pending",
    requestNote: "Please review",
    decisionNote: "",
    decidedBy: null,
    decidedByDisplayName: null,
    decidedAt: null,
    version: 1,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    ...overrides,
  };
}

function comment(overrides: Partial<TaskCommentDto> = {}): TaskCommentDto {
  return {
    id: "cmt_00000000000000000000000000" as TaskCommentId,
    workspaceId: wksId,
    taskId,
    authorUserId: usrId,
    authorDisplayName: "Alice",
    body: "First comment",
    mentionedUserIds: [],
    version: 1,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

let sharedWindow: Window | null = null;

function installDom() {
  if (!sharedWindow) {
    sharedWindow = new Window({ url: "http://127.0.0.1:3000/" });
  }
  const win = sharedWindow;
  win.document.body.replaceChildren();
  win.document.documentElement.removeAttribute("data-theme");
  win.localStorage.clear();
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  vi.stubGlobal("CustomEvent", win.CustomEvent);
  vi.stubGlobal("customElements", win.customElements);
  vi.stubGlobal("MutationObserver", win.MutationObserver);
  return win;
}

function timelineShadow(pane: HTMLElement): ShadowRoot | null {
  const el = pane.querySelector("timeline-kit");
  return el?.shadowRoot ?? null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 4000) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("collaboration workbench feature", () => {
  it("renders the home summary without portfolio surfaces and routes task/inbox clicks", async () => {
    installDom();
    const i18n = createI18n();
    const home: HomeSummaryResponse = {
      contractVersion: CONTRACT_VERSION,
      workspaceId: wksId,
      timezone: "Asia/Tokyo",
      asOfDate: "2026-12-02",
      myTasksDueSoon: [task({ id: "tsk_00000000000000000000000001" as TaskPublicId })],
      myOverdueTasks: [task({ id: "tsk_00000000000000000000000002" as TaskPublicId, dueOn: "2026-11-01" })],
      pendingApprovalsForMe: [approval()],
      myRequestedApprovals: [approval({ id: "apr_00000000000000000000000001" as TaskApprovalId, status: "approved" })],
      unreadInboxCount: 3,
      recentProjects: [project()],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(home)),
    );
    const onOpenTask = vi.fn();
    const onNavigate = vi.fn();
    const controller = createWorkbenchView({
      mode: "home",
      workspaceId: wksId,
      locale: "en",
      t: (key, params) => i18n.t(key as never, params),
      onOpenTask,
      onNavigate,
    });
    const doc = document as unknown as Document;
    doc.body.appendChild(controller.element);

    await waitFor(
      () => controller.element.querySelector("[data-workbench-inbox-link]") !== null,
      "home summary",
    );
    expect(controller.element.getAttribute("data-workbench-view")).toBe("home");
    expect(controller.element.textContent).not.toMatch(/portfolio|budget|investment/i);
    expect(
      controller.element.querySelectorAll("[data-approval-badge]").length,
    ).toBeGreaterThan(0);

    (
      controller.element.querySelector(
        "[data-workbench-inbox-link]",
      ) as HTMLButtonElement
    ).click();
    expect(onNavigate).toHaveBeenCalledWith("inbox");

    (
      controller.element.querySelector(
        '[data-workbench-task="tsk_00000000000000000000000001"]',
      ) as HTMLButtonElement
    ).click();
    expect(onOpenTask).toHaveBeenCalledWith("tsk_00000000000000000000000001");
    controller.destroy();
  });

  it("renders my tasks with workspace timezone/as-of and groups by due date", async () => {
    installDom();
    const i18n = createI18n();
    const myTasks: MyTasksResponse = {
      contractVersion: CONTRACT_VERSION,
      workspaceId: wksId,
      timezone: "Asia/Tokyo",
      asOfDate: "2026-12-02",
      tasks: [
        task({ id: "tsk_00000000000000000000000011" as TaskPublicId, dueOn: "2026-12-01" }),
        task({ id: "tsk_00000000000000000000000012" as TaskPublicId, dueOn: "2026-12-02" }),
        task({ id: "tsk_00000000000000000000000013" as TaskPublicId, dueOn: "2026-12-10" }),
        task({ id: "tsk_00000000000000000000000014" as TaskPublicId, dueOn: null }),
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async () => json(myTasks)));
    const controller = createWorkbenchView({
      mode: "my-tasks",
      workspaceId: wksId,
      locale: "en",
      t: (key, params) => i18n.t(key as never, params),
      onOpenTask: vi.fn(),
    });
    const doc = document as unknown as Document;
    doc.body.appendChild(controller.element);
    await waitFor(
      () =>
        controller.element.getAttribute("data-workbench-timezone") === "Asia/Tokyo",
      "my tasks",
    );
    expect(controller.element.getAttribute("data-workbench-asof")).toBe("2026-12-02");
    expect(controller.element.textContent).toContain("Overdue");
    expect(controller.element.textContent).toContain("Today");
    expect(controller.element.textContent).toContain("Upcoming");
    expect(controller.element.textContent).toContain("No due date");
    controller.destroy();
  });

  it("marks inbox items read, marks all read, and reports inaccessible item details", async () => {
    installDom();
    const i18n = createI18n();
    const inbox: InboxListResponse = {
      contractVersion: CONTRACT_VERSION,
      workspaceId: wksId,
      unreadCount: 1,
      items: [
        {
          id: "ibx_00000000000000000000000000" as never,
          workspaceId: wksId,
          recipientUserId: usrId,
          kind: "mention",
          actorUserId: usrId,
          actorDisplayName: "Alice",
          projectId: prjId,
          taskId,
          commentId: null,
          approvalId: null,
          title: "Mentioned you",
          bodyPreview: "Please check",
          readAt: null,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      ],
    };
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://127.0.0.1:3000").pathname;
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path.endsWith("/inbox")) return json(inbox);
        if (path.endsWith("/inbox/read-all")) {
          return json({
            contractVersion: CONTRACT_VERSION,
            workspaceId: wksId,
            updatedCount: 1,
            unreadCount: 0,
          });
        }
        if (path.endsWith("/inbox/ibx_00000000000000000000000000/read")) {
          return json({
            contractVersion: CONTRACT_VERSION,
            item: { ...inbox.items[0], readAt: "2026-12-02T00:00:00.000Z" },
            unreadCount: 0,
          });
        }
        if (path.endsWith("/inbox/ibx_00000000000000000000000000")) {
          return json({ error: { code: "NOT_FOUND", messageKey: "error.notFound" } }, 404);
        }
        throw new Error(`Unexpected request: ${init?.method} ${path}`);
      }),
    );
    const controller = createWorkbenchView({
      mode: "inbox",
      workspaceId: wksId,
      locale: "en",
      t: (key, params) => i18n.t(key as never, params),
      onOpenTask: vi.fn(),
    });
    const doc = document as unknown as Document;
    doc.body.appendChild(controller.element);
    await waitFor(
      () => controller.element.querySelector("[data-inbox-read]") !== null,
      "inbox list",
    );

    (
      controller.element.querySelector("[data-inbox-read]") as HTMLButtonElement
    ).click();
    await waitFor(
      () => calls.some((call) => call.endsWith("/read")),
      "mark read request",
    );
    await waitFor(
      () =>
        !(
          controller.element.querySelector(
            "[data-inbox-read]",
          ) as HTMLButtonElement | null
        )?.disabled,
      "mark read settled",
    );

    (
      controller.element.querySelector("[data-inbox-open]") as HTMLButtonElement
    ).click();
    await waitFor(
      () => controller.element.querySelector("[data-workbench-error]") !== null,
      "inaccessible item error",
    );
    expect(controller.element.textContent).toContain("no longer accessible");
    expect(
      calls.filter((call) => call === `GET /api/v1/workspaces/${wksId}/inbox`)
        .length,
    ).toBeGreaterThan(1);
    controller.destroy();
  });

  it("reports closed outcome instead of recorded notice when answering an expired approval request", async () => {
    installDom();
    const i18n = createI18n();
    let answered = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname.endsWith("/inbox")) {
          return json({
            contractVersion: CONTRACT_VERSION,
            workspaceId: wksId,
            unreadCount: 0,
            items: [],
          });
        }
        if (method === "GET" && url.pathname === "/api/v1/approval-requests") {
          return json({
            contractVersion: CONTRACT_VERSION,
            items: answered
              ? []
              : [
                  {
                    requestId: "apr_00000000000000000000000001",
                    operationId: "opr_00000000000000000000000001",
                    taskRef: taskId,
                    taskTitle: "Release checklist",
                    requestedDueOn: "2027-02-21",
                    currentDueOn: "2027-01-31",
                    delayDays: 21,
                    requester: "Alice",
                    dueAt: "2027-01-07T09:00:00.000Z",
                  },
                ],
          });
        }
        if (
          method === "POST" &&
          url.pathname ===
            "/api/v1/approval-requests/apr_00000000000000000000000001/answer"
        ) {
          answered = true;
          return json({
            contractVersion: CONTRACT_VERSION,
            status: "closed",
            result: "expired",
          });
        }
        return json({}, 404);
      }),
    );

    const controller = createWorkbenchView({
      mode: "inbox",
      workspaceId: wksId,
      locale: "en",
      t: (key, params) => i18n.t(key as never, params),
      onOpenTask: vi.fn(),
    });
    const doc = document as unknown as Document;
    doc.body.appendChild(controller.element);

    await waitFor(
      () =>
        controller.element.querySelector(
          '[data-approval-approve="apr_00000000000000000000000001"]',
        ) !== null,
      "pending approval request",
    );

    (
      controller.element.querySelector(
        '[data-approval-approve="apr_00000000000000000000000001"]',
      ) as HTMLButtonElement
    ).click();

    await waitFor(
      () => controller.element.querySelector("[data-workbench-notice]") !== null,
      "closed notice",
    );
    const notice =
      controller.element.querySelector("[data-workbench-notice]")
        ?.textContent ?? "";
    expect(notice).toBe("This approval request has already expired.");
    expect(notice).not.toContain("Approval recorded");
    controller.destroy();
  });

  it("restores and purges trash items only when the server grants permission", async () => {
    installDom();
    const i18n = createI18n();
    const trash: TrashListResponse = {
      contractVersion: CONTRACT_VERSION,
      workspaceId: wksId,
      items: [
        {
          itemType: "task",
          id: taskId,
          workspaceId: wksId,
          projectId: prjId,
          projectName: "Core",
          title: "Deleted task",
          issueKey: "PRD-9",
          deletedAt: "2026-11-30T00:00:00.000Z",
          canRestore: true,
          canPurge: true,
        },
        {
          itemType: "note",
          id: "not_00000000000000000000000000" as never,
          workspaceId: wksId,
          projectId: null,
          projectName: "Workspace",
          title: "Deleted note",
          deletedAt: "2026-11-29T00:00:00.000Z",
          canRestore: false,
          canPurge: false,
        },
      ],
    };
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://127.0.0.1:3000").pathname;
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path.endsWith("/trash")) return json(trash);
        if (path.endsWith("/restore")) {
          return json({
            contractVersion: CONTRACT_VERSION,
            itemType: "task",
            id: taskId,
            restored: true,
          });
        }
        if (init?.method === "DELETE") {
          return json({
            contractVersion: CONTRACT_VERSION,
            itemType: "task",
            id: taskId,
            purged: true,
          });
        }
        throw new Error(`Unexpected request: ${init?.method} ${path}`);
      }),
    );
    const controller = createWorkbenchView({
      mode: "trash",
      workspaceId: wksId,
      locale: "en",
      t: (key, params) => i18n.t(key as never, params),
      onOpenTask: vi.fn(),
    });
    const doc = document as unknown as Document;
    doc.body.appendChild(controller.element);
    await waitFor(
      () => controller.element.querySelector("[data-trash-restore]") !== null,
      "trash list",
    );
    const noteItem = controller.element.querySelector(
      '[data-trash-item-type="note"]',
    )!;
    expect(noteItem.querySelector("[data-trash-restore]")).toBeNull();
    expect(noteItem.querySelector("[data-trash-purge]")).toBeNull();

    (
      controller.element.querySelector("[data-trash-restore]") as HTMLButtonElement
    ).click();
    await waitFor(
      () => calls.some((call) => call.endsWith("/restore")),
      "restore request",
    );
    await waitFor(
      () =>
        !(
          controller.element.querySelector(
            "[data-trash-purge]",
          ) as HTMLButtonElement | null
        )?.disabled,
      "restore settled",
    );
    (
      controller.element.querySelector("[data-trash-purge]") as HTMLButtonElement
    ).click();
    await waitFor(
      () => calls.some((call) => call.startsWith("DELETE ")),
      "purge request",
    );
    controller.destroy();
  });
});

describe("TaskPane collaboration sections", () => {
  function taskPaneFetch() {
    const calls: string[] = [];
    let comments = [comment()];
    let approvals = [approval()];
    const activity = [
      {
        id: "evt_00000000000000000000000000" as never,
        eventId: "evt_00000000000000000000000000" as never,
        eventType: "task.comment.created",
        action: "task.comment.create",
        actorUserId: usrId,
        actorDisplayName: "Alice",
        targetType: "comment",
        targetId: "cmt_00000000000000000000000000",
        details: {},
        occurredAt: "2026-11-30T00:00:00.000Z",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://127.0.0.1:3000").pathname;
        const method = init?.method ?? "GET";
        calls.push(`${method} ${path}`);
        if (method === "GET" && path === `/api/v1/tasks/${taskId}`) {
          return json({ contractVersion: CONTRACT_VERSION, task: task() });
        }
        if (method === "GET" && path.endsWith("/tasks")) {
          return json({ contractVersion: CONTRACT_VERSION, tasks: [] });
        }
        if (method === "GET" && path.endsWith("/members")) {
          return json({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (method === "GET" && path.endsWith("/attachments")) {
          return json({ contractVersion: CONTRACT_VERSION, attachments: [] });
        }
        if (method === "GET" && path.endsWith("/dependencies")) {
          return json({
            contractVersion: CONTRACT_VERSION,
            blockers: [],
            blocking: [],
          });
        }
        if (method === "GET" && path.endsWith("/timeline")) {
          const scope = {
            tenantId: wksId,
            subject: { type: "task", id: taskId },
          };
          return json({
            contractVersion: CONTRACT_VERSION,
            page: {
              scope,
              viewId: "view_001",
              accessVersion: "v1:prj:member:m:d0:0",
              entries: [
                ...comments.map((item) => ({
                  schemaVersion: 1,
                  id: item.id,
                  scope,
                  projectionVersion: item.version,
                  family: "comment",
                  eventType: "comment.created",
                  recordedAt: item.createdAt,
                  audience: "participants",
                  actor: {
                    kind: "user",
                    id: item.authorUserId,
                    label: item.authorDisplayName ?? item.authorUserId,
                  },
                  summary: item.body,
                  source: { name: "prood.comments" },
                  contentState: "visible",
                  content: {
                    kind: "comment",
                    body: { format: "plain", text: item.body },
                  },
                })),
                ...activity.map((item) => ({
                  schemaVersion: 1,
                  id: item.eventId,
                  scope,
                  projectionVersion: 1,
                  family: "activity",
                  eventType: item.eventType,
                  recordedAt: item.occurredAt,
                  audience: "participants",
                  actor: item.actorUserId
                    ? {
                        kind: "user",
                        id: item.actorUserId,
                        label: item.actorDisplayName ?? item.actorUserId,
                      }
                    : { kind: "system", label: "System" },
                  summary: item.action,
                  source: { name: "prood.activity", eventId: item.eventId },
                  contentState: "visible",
                  content: { kind: "activity" },
                })),
              ],
              nextCursor: null,
              capabilities: {
                commentAudiences: ["participants"],
                maxCommentBytes: 16384,
              },
            },
          });
        }
        if (method === "POST" && path.endsWith("/timeline/comments")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            submissionId: string;
            body: { text: string };
          };
          const created = comment({
            id: "cmt_00000000000000000000000001" as TaskCommentId,
            body: body.body.text,
          });
          comments = [...comments, created];
          return json(
            {
              contractVersion: CONTRACT_VERSION,
              submission: {
                status: "committed",
                receipt: {
                  submissionId: body.submissionId,
                  scope: {
                    tenantId: wksId,
                    subject: { type: "task", id: taskId },
                  },
                  entryId: created.id,
                  committedAt: created.createdAt,
                  projection: "ready",
                },
              },
            },
            201,
          );
        }
        if (method === "GET" && path.endsWith("/comments")) {
          return json({ contractVersion: CONTRACT_VERSION, comments });
        }
        if (method === "POST" && path.endsWith("/comments")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { body: string };
          comments = [
            ...comments,
            comment({
              id: "cmt_00000000000000000000000001" as TaskCommentId,
              body: body.body,
            }),
          ];
          return json(
            {
              contractVersion: CONTRACT_VERSION,
              comment: comments[comments.length - 1],
            },
            201,
          );
        }
        if (method === "GET" && path.endsWith("/approvals")) {
          return json({ contractVersion: CONTRACT_VERSION, approvals });
        }
        if (method === "POST" && path.endsWith("/decide")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            decision: "approved" | "rejected";
          };
          approvals = [
            {
              ...approvals[0]!,
              status: body.decision,
              version: 2,
            },
          ];
          return json({
            contractVersion: CONTRACT_VERSION,
            approval: approvals[0],
          });
        }
        if (method === "POST" && path.endsWith("/approvals")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            note?: string;
          };
          return json(
            {
              contractVersion: CONTRACT_VERSION,
              approval: approval({
                id: "apr_00000000000000000000000001" as TaskApprovalId,
                requestNote: body.note ?? "",
              }),
            },
            201,
          );
        }
        if (method === "GET" && path.endsWith("/activity")) {
          return json({
            contractVersion: CONTRACT_VERSION,
            taskId,
            items: activity,
          });
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      }),
    );
    return { calls };
  }

  it("renders comments, approvals and activity; posts comments and approves pending requests", async () => {
    const win = installDom();
    const { calls } = taskPaneFetch();
    const i18n = createI18n();
    const pane = new TaskPaneController({
      taskId,
      project: project(),
      projects: [project()],
      i18n,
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

    await waitFor(() => {
      const shadow = timelineShadow(pane.element);
      return (
        shadow !== null &&
        shadow.querySelector("[part~='comment']") !== null &&
        shadow.querySelector("[part~='activity']") !== null &&
        pane.element.querySelector("[data-task-pane-approval-id]") !== null
      );
    }, "collaboration sections");
    expect(
      pane.element.querySelector("[data-task-pane-approval-status]")?.getAttribute(
        "data-task-pane-approval-status",
      ),
    ).toBe("pending");

    const shadow = timelineShadow(pane.element)!;
    const input = shadow.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "Hello @alice";
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    shadow
      .querySelector<HTMLButtonElement>("[part~='submit-button']")!
      .click();
    await waitFor(
      () => calls.filter((call) => call.startsWith("POST ") && call.endsWith("/timeline/comments")).length > 0,
      "comment post",
    );

    const approve = pane.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-approval-approve]",
    )!;
    approve.click();
    await waitFor(
      () => calls.some((call) => call.endsWith("/decide")),
      "approval decision",
    );
    pane.destroy();
  });

  it("guards the Cmd/Ctrl+Enter comment edit shortcut during IME composition", async () => {
    const win = installDom();
    const { calls } = taskPaneFetch();
    const i18n = createI18n();
    const pane = new TaskPaneController({
      taskId,
      project: project(),
      projects: [project()],
      i18n,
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
    await waitFor(
      () =>
        Boolean(
          timelineShadow(pane.element)?.querySelector(
            "[part~='composer'] textarea",
          ),
        ),
      "timeline composer",
    );
    const input = timelineShadow(pane.element)!.querySelector<HTMLTextAreaElement>(
      "[part~='composer'] textarea",
    )!;
    input.value = "Composing";
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    // TimelineKit's composer treats Enter / Cmd+Enter as newline and never auto-submits during IME composition.
    input.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      calls.some((call) => call.startsWith("POST ") && call.endsWith("/timeline/comments")),
    ).toBe(false);

    timelineShadow(pane.element)!
      .querySelector<HTMLButtonElement>("[part~='submit-button']")!
      .click();
    await waitFor(
      () =>
        calls.some(
          (call) => call.startsWith("POST ") && call.endsWith("/timeline/comments"),
        ),
      "comment post via submit button",
    );
    pane.destroy();
  });

  it("disposes cached workbench controller on teardown and user change", async () => {
    installDom();
    await ensureWorkbenchFeature();
    const i18n = createI18n();
    let activeInboxTitle = "User A private inbox";
    let inboxFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input), "http://127.0.0.1:3000").pathname;
        if (path.endsWith("/inbox")) {
          inboxFetchCount += 1;
          const payload: InboxListResponse = {
            contractVersion: CONTRACT_VERSION,
            workspaceId: wksId,
            unreadCount: 1,
            items: [
              {
                id: `ibx_0000000000000000000000000${inboxFetchCount}` as never,
                workspaceId: wksId,
                recipientUserId: usrId,
                kind: "mention",
                actorUserId: usrId,
                actorDisplayName: "Alice",
                projectId: prjId,
                taskId,
                commentId: null,
                approvalId: null,
                title: activeInboxTitle,
                bodyPreview: "Secret",
                readAt: null,
                createdAt: "2026-12-02T00:00:00.000Z",
              },
            ],
          };
          return json(payload);
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );

    const elA = renderWorkbenchView({
      mode: "inbox",
      workspaceId: wksId,
      userId: "usr_00000000000000000000000001",
      i18n,
      onOpenTask: vi.fn(),
    });
    await waitFor(
      () => (elA.textContent ?? "").includes("User A private inbox"),
      "user A inbox",
    );

    // Explicit teardown (sign-out) disposes controller and reloads on next render.
    destroyWorkbenchView();
    activeInboxTitle = "User B private inbox";
    const elB = renderWorkbenchView({
      mode: "inbox",
      workspaceId: wksId,
      userId: "usr_00000000000000000000000001",
      i18n,
      onOpenTask: vi.fn(),
    });
    expect(elB).not.toBe(elA);
    await waitFor(
      () => (elB.textContent ?? "").includes("User B private inbox"),
      "post-teardown inbox",
    );

    // Switching userId in place also disposes the previous user's controller.
    activeInboxTitle = "User C private inbox";
    const elC = renderWorkbenchView({
      mode: "inbox",
      workspaceId: wksId,
      userId: "usr_00000000000000000000000002",
      i18n,
      onOpenTask: vi.fn(),
    });
    expect(elC).not.toBe(elB);
    await waitFor(
      () => (elC.textContent ?? "").includes("User C private inbox"),
      "user C inbox",
    );
    expect(elC.textContent).not.toContain("User B private inbox");
    destroyWorkbenchView();
  });

  it("preserves comment version captured when editing starts across background refreshes", async () => {
    const win = installDom();
    let commentVersion = 1;
    let serverBody = "Original comment";
    let capturedExpectedVersion: number | null = null;
    const commentId = "cmt_00000000000000000000000000" as TaskCommentId;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.pathname.endsWith(`/tasks/${taskId}`)) {
          return json({ contractVersion: CONTRACT_VERSION, task: task() });
        }
        if (method === "GET" && url.pathname.endsWith("/statuses")) {
          return json({ contractVersion: CONTRACT_VERSION, statuses: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/members")) {
          return json({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/dependencies")) {
          return json({ contractVersion: CONTRACT_VERSION, blockers: [], blocking: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/timeline")) {
          const scope = {
            tenantId: wksId,
            subject: { type: "task", id: taskId },
          };
          return json({
            contractVersion: CONTRACT_VERSION,
            page: {
              scope,
              viewId: `view_${commentVersion}`,
              accessVersion: "v1:prj:member:m:d0:0",
              entries: [
                {
                  schemaVersion: 1,
                  id: commentId,
                  scope,
                  projectionVersion: commentVersion,
                  family: "comment",
                  eventType: "comment.created",
                  recordedAt: "2026-12-01T00:00:00.000Z",
                  audience: "participants",
                  actor: { kind: "user", id: usrId, label: "Alice" },
                  summary: serverBody,
                  source: { name: "prood.comments" },
                  contentState: "visible",
                  content: {
                    kind: "comment",
                    body: { format: "plain", text: serverBody },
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
        if (method === "GET" && url.pathname.endsWith("/comments")) {
          const item: TaskCommentDto = {
            id: commentId,
            workspaceId: wksId,
            taskId,
            authorUserId: usrId,
            authorDisplayName: "Alice",
            body: serverBody,
            mentionedUserIds: [],
            version: commentVersion,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            deletedAt: null,
          };
          return json({ contractVersion: CONTRACT_VERSION, comments: [item] });
        }
        if (method === "PATCH" && url.pathname.endsWith(`/comments/${commentId}`)) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            body?: string;
            expectedVersion?: number;
          };
          capturedExpectedVersion = body.expectedVersion ?? null;
          if (body.expectedVersion !== commentVersion) {
            return json(
              { error: { code: "VERSION_CONFLICT", messageKey: "error.versionConflict" } },
              409,
            );
          }
          return json({ contractVersion: CONTRACT_VERSION });
        }
        if (method === "GET" && url.pathname.endsWith("/approvals")) {
          return json({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/activity")) {
          return json({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/attachments")) {
          return json({ contractVersion: CONTRACT_VERSION, attachments: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const i18n = createI18n();
    const pane = new TaskPaneController({
      taskId,
      project: project(),
      projects: [project()],
      i18n,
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
    await waitFor(
      () =>
        Boolean(
          timelineShadow(pane.element)?.querySelector("[part~='entry-action']"),
        ),
      "comment edit button",
    );

    // Begin editing at version 1 via TimelineKit entryActions -> Prood external edit dialog.
    const editBtn = Array.from(
      timelineShadow(pane.element)!.querySelectorAll<HTMLButtonElement>(
        "[part~='entry-action']",
      ),
    ).find((btn) => btn.textContent?.trim() === "Edit")!;
    editBtn.click();
    const editInput = pane.element.querySelector<HTMLTextAreaElement>(
      `[data-task-pane-comment-edit-input="${commentId}"]`,
    )!;
    editInput.value = "Stale draft from v1";
    editInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    // Intervening edit bumps comment to version 2 and triggers SSE refresh.
    commentVersion = 2;
    serverBody = "Remote v2 edit";
    pane.handleRealtimeEvent({
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: "evt_00000000000000000000000001" as never,
      eventType: "task.comment.updated",
      workspaceId: wksId,
      projectId: prjId,
      taskId,
      commentId,
      occurredAt: "2026-12-02T00:00:00.000Z",
      cursor: "cur",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Saving must still send expectedVersion = 1 (resulting in 409 conflict, not silent overwrite).
    pane.element
      .querySelector<HTMLButtonElement>(`[data-task-pane-comment-save="${commentId}"]`)!
      .click();
    await waitFor(
      () => capturedExpectedVersion !== null,
      "comment save request",
    );
    expect(capturedExpectedVersion).toBe(1);
    await waitFor(
      () => pane.element.querySelector("[data-task-pane-comments-error]") !== null,
      "conflict error banner",
    );
    pane.destroy();
  });

  it("reports unsaved changes for active comment edits and approval decision notes", async () => {
    const win = installDom();
    taskPaneFetch();
    const i18n = createI18n();
    const pane = new TaskPaneController({
      taskId,
      project: project(),
      projects: [project()],
      i18n,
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
    await waitFor(
      () =>
        Boolean(
          timelineShadow(pane.element)?.querySelector("[part~='entry-action']"),
        ) &&
        pane.element.querySelector("[data-task-pane-approval-decision-note]") !==
          null,
      "comment edit and decision note controls",
    );
    expect(pane.hasUnsavedChanges()).toBe(false);

    // Editing a comment without changing text is not dirty; modifying text marks unsaved.
    const editBtn = Array.from(
      timelineShadow(pane.element)!.querySelectorAll<HTMLButtonElement>(
        "[part~='entry-action']",
      ),
    ).find((btn) => btn.textContent?.trim() === "Edit")!;
    editBtn.click();
    expect(pane.hasUnsavedChanges()).toBe(false);

    const editInput = pane.element.querySelector<HTMLTextAreaElement>(
      "[data-task-pane-comment-edit-input]",
    )!;
    editInput.value = "Modified comment draft";
    editInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(true);

    pane.element
      .querySelector<HTMLButtonElement>("[data-task-pane-comment-cancel]")!
      .click();
    expect(pane.hasUnsavedChanges()).toBe(false);

    // Entering an approval decision note marks unsaved until cleared.
    const decisionNote = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-approval-decision-note]",
    )!;
    decisionNote.value = "Looks good to ship";
    decisionNote.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(true);

    decisionNote.value = "   ";
    decisionNote.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    expect(pane.hasUnsavedChanges()).toBe(false);
    pane.destroy();
  });

  it("refreshes workbench on project access changes and reloads active project on task.restored", async () => {
    const win = installDom();
    const listeners = new Map<string, Array<(e: MessageEvent) => void>>();
    class FakeEventSource {
      onerror: (() => void) | null = null;
      addEventListener(type: string, cb: (e: MessageEvent) => void): void {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      }
      close(): void {}
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    let workbenchRefreshes = 0;
    win.addEventListener("prood:workbench-refresh", () => {
      workbenchRefreshes += 1;
    });

    const reloadProject = vi.fn();
    const reloadWorkspace = vi.fn();
    const controller = createShellRealtimeController({
      getActiveWorkspaceId: () => wksId,
      getActiveProjectId: () => prjId,
      getTasks: () => [],
      setTasks: vi.fn(),
      reloadWorkspace,
      reloadProject,
      refreshSession: vi.fn(),
      pushPendingEvent: vi.fn(),
      formatTaskNotice: (title) => title,
    });
    controller.connect(wksId);

    const emitChange = (payload: Record<string, unknown>) => {
      for (const cb of listeners.get("change") ?? []) {
        cb({ data: JSON.stringify(payload) } as MessageEvent);
      }
    };

    emitChange({
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: "evt_00000000000000000000000010",
      eventType: "project.member.updated",
      workspaceId: wksId,
      projectId: prjId,
      occurredAt: "2026-12-02T00:00:00.000Z",
      cursor: "c1",
    });
    expect(workbenchRefreshes).toBe(1);
    expect(reloadWorkspace).toHaveBeenCalledWith(wksId);

    emitChange({
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: "evt_00000000000000000000000011",
      eventType: "task.restored",
      workspaceId: wksId,
      projectId: prjId,
      taskId,
      occurredAt: "2026-12-02T00:00:01.000Z",
      cursor: "c2",
    });
    expect(workbenchRefreshes).toBe(2);
    expect(reloadProject).toHaveBeenCalledWith(prjId);

    emitChange({
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: "evt_00000000000000000000000012",
      eventType: "task.started",
      workspaceId: wksId,
      projectId: prjId,
      taskId,
      occurredAt: "2026-12-02T00:00:02.000Z",
      cursor: "c3",
    });
    expect(workbenchRefreshes).toBe(3);
    controller.close();
  });

  it("reports moved=false when saving an unmoved cross-project task so pane drafts stay intact", async () => {
    const win = installDom();
    const projectA: ProjectDto = {
      ...project(),
      id: "prj_00000000000000000000000001" as ProjectId,
      name: "Project A",
    };
    const projectB: ProjectDto = {
      ...project(),
      id: "prj_00000000000000000000000002" as ProjectId,
      name: "Project B",
    };
    const taskB = task({
      projectId: projectB.id,
      effectiveProjectId: projectB.id,
      title: "Cross-project task",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.pathname.endsWith(`/tasks/${taskId}`)) {
          return json({ contractVersion: CONTRACT_VERSION, task: taskB });
        }
        if (method === "PATCH" && url.pathname.endsWith(`/tasks/${taskId}`)) {
          return json({
            contractVersion: CONTRACT_VERSION,
            task: { ...taskB, title: "Updated cross-project task", version: 2 },
          });
        }
        if (method === "GET" && url.pathname.endsWith("/statuses")) {
          return json({ contractVersion: CONTRACT_VERSION, statuses: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/members")) {
          return json({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/dependencies")) {
          return json({ contractVersion: CONTRACT_VERSION, blockers: [], blocking: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/timeline")) {
          return json({
            contractVersion: CONTRACT_VERSION,
            page: {
              scope: {
                tenantId: wksId,
                subject: { type: "task", id: taskId },
              },
              viewId: "view_cross_project",
              accessVersion: "v1:prj:member:m:d0:0",
              entries: [],
              nextCursor: null,
              capabilities: {
                commentAudiences: ["participants"],
                maxCommentBytes: 16384,
              },
            },
          });
        }
        if (method === "GET" && url.pathname.endsWith("/comments")) {
          return json({ contractVersion: CONTRACT_VERSION, comments: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/approvals")) {
          return json({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/activity")) {
          return json({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/attachments")) {
          return json({ contractVersion: CONTRACT_VERSION, attachments: [] });
        }
        if (method === "GET" && url.pathname.endsWith("/subtasks")) {
          return json({ contractVersion: CONTRACT_VERSION, tasks: [] });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }),
    );

    const savedCalls: Array<{ projectId: ProjectId; moved: boolean | undefined }> = [];
    const i18n = createI18n();
    const pane = new TaskPaneController({
      taskId,
      project: projectA,
      projects: [projectA, projectB],
      i18n,
      canWrite: true,
      currentUserId: usrId,
      onClose: vi.fn(),
      onTaskSaved: (savedTask, moved) => {
        savedCalls.push({ projectId: savedTask.effectiveProjectId, moved });
      },
      onTaskDeleted: vi.fn(),
      onOpenTask: vi.fn(),
      onCopyCreated: vi.fn(),
      onSubtaskCreated: vi.fn(),
    });
    (win.document as unknown as Document).body.appendChild(pane.element);
    await waitFor(
      () =>
        pane.element.querySelector("[data-task-pane-title]") !== null &&
        Boolean(
          timelineShadow(pane.element)?.querySelector(
            "[part~='composer'] textarea",
          ),
        ),
      "cross-project pane loaded",
    );

    const commentInput = timelineShadow(pane.element)!.querySelector<HTMLTextAreaElement>(
      "[part~='composer'] textarea",
    )!;
    commentInput.value = "Unsaved comment draft";
    commentInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    const titleInput = pane.element.querySelector<HTMLInputElement>(
      "[data-task-pane-title]",
    )!;
    titleInput.value = "Updated cross-project task";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    pane.element
      .querySelector<HTMLButtonElement>("[data-task-pane-save]")!
      .click();
    await waitFor(() => savedCalls.length === 1, "save callback");
    expect(savedCalls[0]).toEqual({ projectId: projectB.id, moved: false });
    expect(pane.hasUnsavedChanges()).toBe(true);
    expect(
      timelineShadow(pane.element)?.querySelector<HTMLTextAreaElement>(
        "[part~='composer'] textarea",
      )?.value,
    ).toBe("Unsaved comment draft");
    pane.destroy();
  });
});
