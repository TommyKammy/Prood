import { readFileSync } from "node:fs";
import {
  CONTRACT_VERSION,
  type CustomFieldDefinitionDto,
  type DueChangeRequestDto,
  type ProjectDto,
  type TaskApprovalDto,
  type TaskDto,
} from "@prood/contracts";
import type {
  CycleId,
  CustomFieldId,
  ProjectId,
  StatusId,
  TaskApprovalId,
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
import { getGroupSummary, renderGroupBadges } from "../../apps/web/src/task-pane/extra-groups.js";
import {
  areTaskCustomFieldsEqual,
  eventTargetsTask,
  isNewerTaskSnapshot,
} from "../../apps/web/src/task-pane/state.js";

const wksId = "wks_00000000000000000000000001" as WorkspaceId;
const prjId = "prj_00000000000000000000000001" as ProjectId;
const prj2Id = "prj_00000000000000000000000002" as ProjectId;
const stsId = "sts_00000000000000000000000001" as StatusId;
const tskId = "tsk_00000000000000000000000001" as TaskPublicId;
const usrId = "usr_00000000000000000000000001" as UserId;
const cycId = "cyc_00000000000000000000000001" as CycleId;
const cfId = "cfd_00000000000000000000000001" as CustomFieldId;
const aprId = "apr_00000000000000000000000001" as TaskApprovalId;

function makeProject(id: ProjectId = prjId, name = "Alpha"): ProjectDto {
  return {
    id,
    workspaceId: wksId,
    kind: "general",
    visibility: "workspace",
    name,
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
        projectId: id,
        name: "Todo",
        category: "todo",
        position: 0,
      },
    ],
  };
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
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
    title: "Restructure TaskPane",
    description: "",
    statusId: stsId,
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
  vi.stubGlobal("HTMLButtonElement", win.HTMLButtonElement);
  vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
  vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
  vi.stubGlobal("HTMLDetailsElement", win.HTMLDetailsElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  vi.stubGlobal("MutationObserver", win.MutationObserver);
  return win;
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("Phase 28 PR-C: UX-209 TaskPane restructure & controller split", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("extracts focused controllers with unidirectional imports and keeps task-pane.ts compact", () => {
    const src = readFileSync("apps/web/src/task-pane.ts", "utf8");
    const lineCount = src.split("\n").length;
    expect(lineCount).toBeLessThan(1500);
    expect(src).toContain("TaskPaneHeaderController");
    expect(src).toContain("TaskPanePropertiesController");
    expect(src).toContain("TaskPanePlacementsController");
    expect(src).toContain("TaskPaneSyncController");
    expect(src).toContain("initialTaskPaneState");
    expect(src).toContain("applyTaskPaneRealtimeState");
    expect(src).toContain("applyTaskPaneConflictState");

    for (const file of [
      "apps/web/src/task-pane/state.ts",
      "apps/web/src/task-pane/form-body.ts",
      "apps/web/src/task-pane/extra-groups.ts",
      "apps/web/src/task-pane/header-actions.ts",
      "apps/web/src/task-pane/properties-form.ts",
      "apps/web/src/task-pane/placements-and-actions.ts",
      "apps/web/src/task-pane/sync-controller.ts",
    ]) {
      const mod = readFileSync(file, "utf8");
      expect(mod).not.toMatch(/from\s+["']\.\.\/task-pane\.js["']/);
    }

    const css = readFileSync("apps/web/src/styles-views.css", "utf8");
    expect(css).toContain("container-name: task-pane;");
    expect(css).toMatch(/\.prood-pane-properties\[data-task-pane-primary-grid\]\s*\{[^}]*grid-template-columns:\s*repeat\(2,/);
    expect(css).toContain('.prood-pane-description[data-pane-desc-empty="true"]:not(:focus-within) textarea');
    expect(css).toContain('[data-memberships-single="true"]');
    expect(css).toContain(".prood-pane-group-badge");
  });

  it("counts zero hours, reconciles pending approvals and distinguishes active requests from pending decisions", () => {
    const counts = {
      customFields: 0, recurring: false, githubLinks: 0,
      pendingApprovals: 0, activeChanges: 1, pendingChange: false,
      attachments: 2, dependencies: 3, blockers: 1,
    };
    const task = makeTask({ estimateHours: 0, actualHours: 0, approvalStatus: "pending" });
    const summary = getGroupSummary(task, counts);
    expect(summary).toEqual({ fields: 2, related: 5, requests: 2, pending: true, blockers: 1 });
    expect(getGroupSummary(task, { ...counts, pendingApprovals: 1 })).toEqual(summary);
    expect(getGroupSummary(makeTask(), counts)).toMatchObject({ requests: 1, pending: false });
    expect(getGroupSummary(makeTask(), { ...counts, pendingChange: true })).toMatchObject({
      requests: 1, pending: true,
    });
  });

  it("respects a manually collapsed requests group until the next transition from empty", () => {
    installDom();
    const root = document.createElement("div");
    const group = document.createElement("details");
    group.dataset.paneGroup = "requests";
    const badge = document.createElement("span");
    badge.dataset.paneGroupBadge = "requests";
    group.append(badge);
    root.append(group);
    const { t } = createI18n({ locale: "en" });
    const update = (requests: number) => renderGroupBadges(root, t, {
      fields: 0, related: 0, requests, pending: requests > 0, blockers: 0,
    });
    update(1);
    expect(group.open).toBe(true);
    group.open = false;
    update(2);
    expect(group.open).toBe(false);
    expect(badge.textContent).toBe("2");
    update(0);
    expect(badge.hidden).toBe(true);
    update(1);
    expect(badge.hidden).toBe(false);
    expect(group.open).toBe(true);
  });

  it("exports pure state helpers with unchanged semantics", () => {
    const base = makeTask({ customFields: { [cfId]: "a" } });
    const newer = makeTask({ version: 2, updatedAt: "2026-12-01T01:00:00.000Z" });
    expect(eventTargetsTask({ taskId: tskId }, tskId)).toBe(true);
    expect(eventTargetsTask({ task: newer }, tskId)).toBe(true);
    expect(eventTargetsTask({ taskId: "tsk_other" as TaskPublicId }, tskId)).toBe(false);
    expect(isNewerTaskSnapshot(newer, base)).toBe(true);
    expect(isNewerTaskSnapshot(base, newer)).toBe(false);
    expect(areTaskCustomFieldsEqual({ [cfId]: ["a", "b"] }, { [cfId]: ["a", "b"] })).toBe(true);
    expect(areTaskCustomFieldsEqual({ [cfId]: ["a"] }, { [cfId]: ["b"] })).toBe(false);

    const init = initialTaskPaneState(base);
    const conflict = applyTaskPaneConflictState(init, 4);
    expect(conflict.conflictCurrentVersion).toBe(4);
    const updated = applyTaskPaneRealtimeState(
      init,
      { eventType: "task.updated", taskId: tskId, task: newer },
      tskId,
    );
    expect(updated.baseVersion).toBe(2);
  });

  it("renders 2-column primary grid, compact empty description attrs, single-project memberships, and live group count badges", async () => {
    installDom();
    const project1 = makeProject(prjId, "Alpha");
    const project2 = makeProject(prj2Id, "Beta");
    const task = makeTask({
      cycleId: cycId,
      taskKind: "milestone",
      progress: 50,
      description: "",
      customFields: { [cfId]: "Priority" },
    });
    const cfDef: CustomFieldDefinitionDto = {
      id: cfId,
      workspaceId: wksId,
      projectId: prjId,
      name: "Tier",
      description: "",
      fieldType: "text",
      options: [],
      required: false,
      position: 0,
      version: 1,
      deletedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const pendingApproval: TaskApprovalDto = {
      id: aprId,
      taskId: tskId,
      workspaceId: wksId,
      status: "pending",
      approverUserId: usrId,
      approverDisplayName: "Alice",
      requestedBy: usrId,
      requestedByDisplayName: "Alice",
      requestNote: "Check",
      decisionNote: "",
      decidedBy: null,
      decidedByDisplayName: null,
      decidedAt: null,
      version: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const dueReq = {
      operationId: "op_1",
      taskId: tskId,
      workspaceId: wksId,
      status: "pending",
      requestedDueOn: "2027-02-01",
      originalDueOn: null,
      requestedBy: usrId,
      decisionReason: null,
      cancellationSource: null,
      calendar: { status: "pending" },
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as unknown as DueChangeRequestDto;

    let membershipsPayload: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/approvals")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [pendingApproval] });
        }
        if (url.includes("/due-change-requests")) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            items: [dueReq],
            changeSets: [],
          });
        }
        if (url.includes("/custom-fields")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, fields: [cfDef] });
        }
        if (url.includes("/github-links")) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            links: [
              {
                id: "gh_1",
                taskId: tskId,
                kind: "pr",
                number: 42,
                title: "Refactor",
                repositoryFullName: "acme/prood",
                state: "open",
                url: "https://github.com/acme/prood/pull/42",
              },
            ],
          });
        }
        if (url.includes("/similar")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.includes("/recurrence")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, recurrence: null });
        }
        if (url.includes("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (url.includes("/dependencies")) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            blockers: [],
            blocking: [],
          });
        }
        if (url.includes(`/api/v1/tasks/${tskId}`)) {
          if (
            url.includes("/comments") ||
            url.includes("/attachments") ||
            url.includes("/followers") ||
            url.includes("/reactions") ||
            url.includes("/subtasks") ||
            url.includes("/automation") ||
            url.includes("/cycles")
          ) {
            return jsonRes({
              contractVersion: CONTRACT_VERSION,
              items: [],
              comments: [],
              attachments: [],
              followers: [],
              reactions: [],
              subtasks: [],
              tasks: [],
              cycles: [],
              rules: [],
            });
          }
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task,
            memberships: membershipsPayload,
          });
        }
        return jsonRes({ contractVersion: CONTRACT_VERSION, items: [], tasks: [], cycles: [] });
      }),
    );

    const pane = new TaskPaneController({
      taskId: tskId,
      project: project1,
      projects: [project1, project2],
      i18n: createI18n({ locale: "en" }),
      canWrite: true,
      currentUserId: usrId,
      initiallyExpanded: true,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    document.body.appendChild(pane.element);
    await flush();

    // The primary grid contains assignee and due date.
    const primaryGrid = pane.element.querySelector("[data-task-pane-primary-grid='true']");
    expect(primaryGrid).not.toBeNull();
    expect(primaryGrid!.children.length).toBe(2);
    expect(primaryGrid!.querySelector("[data-task-pane-assignee]")).not.toBeNull();
    expect(primaryGrid!.querySelector("[data-task-pane-due]")).not.toBeNull();
    expect(pane.element.querySelector(".prood-pane-top [data-task-pane-status]")).not.toBeNull();
    const secondary = pane.element.querySelector<HTMLDetailsElement>("[data-pane-group=fields]")!;
    expect(secondary.open).toBe(false);
    expect(secondary.querySelector("[data-task-pane-start]")).not.toBeNull();
    expect(secondary.querySelector("[data-task-pane-section]")).not.toBeNull();
    expect(secondary.querySelector(".prood-pane-effort [data-task-pane-estimate]")).not.toBeNull();
    expect(secondary.querySelector(".prood-pane-effort [data-task-pane-actual]")).not.toBeNull();

    // Option A expanded layout keeps single vertical flow (form body precedes discussion switcher)
    expect(pane.element.classList.contains("is-expanded")).toBe(true);
    const inner = pane.element.querySelector(".prood-task-pane-inner")!;
    const formBody = inner.querySelector(":scope > [data-task-pane-form-body]")!;
    const timeline = inner.querySelector(":scope > [data-task-pane-timeline-section]")!;
    expect(
      Boolean(formBody.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Compact empty description attrs flip cleanly when entering Markdown mode
    const descSection = pane.element.querySelector<HTMLElement>("[data-task-desc-section]")!;
    expect(descSection.dataset.paneDescEmpty).toBe("true");
    expect(descSection.dataset.paneDescEditing).toBe("false");
    pane.element.querySelector<HTMLButtonElement>('[data-task-desc-mode="markdown"]')!.click();
    expect(descSection.dataset.paneDescEditing).toBe("true");

    // Single-project membership marker flips to false when secondary project exists
    const membershipsEl = pane.element.querySelector<HTMLElement>("[data-pane-group=related] [data-memberships]")!;
    expect(membershipsEl.dataset.membershipsSingle).toBe("true");

    membershipsPayload = [
      {
        projectId: prj2Id,
        projectName: "Beta",
        sectionId: null,
        sectionName: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        canEdit: true,
      },
    ];
    await pane.refreshMemberships();
    const updatedMemberships = pane.element.querySelector<HTMLElement>("[data-memberships]")!;
    expect(updatedMemberships.dataset.membershipsSingle).toBe("false");

    // Group count badges reflect task fields + loaded sections
    // fields: cycle(1) + milestone(1) + progress(1) + customField(1) + githubLink(1) = 5
    const fieldsBadge = pane.element.querySelector<HTMLElement>('[data-pane-group-badge="fields"]')!;
    expect(fieldsBadge.hidden).toBe(false);
    expect(fieldsBadge.textContent).toBe("5");
    expect(
      pane.element.querySelector<HTMLElement>('[data-pane-group="fields"]')!.dataset.hasItems,
    ).toBe("true");

    // requests: pendingApproval(1) + pendingDueChange(1) = 2
    const requestsBadge = pane.element.querySelector<HTMLElement>('[data-pane-group-badge="requests"]')!;
    expect(requestsBadge.hidden).toBe(false);
    expect(requestsBadge.textContent).toBe("2");
    expect(
      pane.element.querySelector<HTMLElement>('[data-pane-group="requests"]')!.dataset.hasItems,
    ).toBe("true");

    pane.destroy();
  });

  it("M1 & badge reset: historical returned due-change request does not inflate requests badge", async () => {
    installDom();
    const project = makeProject(prjId, "Alpha");
    const task = makeTask({ description: "" });
    const appliedLatest = {
      operationId: "op_new",
      taskId: tskId,
      workspaceId: wksId,
      status: "applied",
      requestedDueOn: "2027-03-01",
      originalDueOn: null,
      requestedBy: usrId,
      decisionReason: null,
      cancellationSource: null,
      calendar: { status: "reflected" },
      createdAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
    } as unknown as DueChangeRequestDto;
    const oldReturned = {
      operationId: "op_old",
      taskId: tskId,
      workspaceId: wksId,
      status: "rejected",
      requestedDueOn: "2027-02-01",
      originalDueOn: null,
      requestedBy: usrId,
      decisionReason: "returned",
      cancellationSource: null,
      calendar: { status: "not_applicable" },
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as unknown as DueChangeRequestDto;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/due-change-requests")) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            items: [appliedLatest, oldReturned],
            changeSets: [],
          });
        }
        if (url.includes("/approvals")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.includes("/dependencies")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, blockers: [], blocking: [] });
        }
        if (url.includes("/custom-fields")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, fields: [] });
        }
        if (url.includes("/github-links")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, links: [] });
        }
        if (url.includes("/similar")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.includes("/recurrence")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, recurrence: null });
        }
        if (url.includes("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (url.includes(`/api/v1/tasks/${tskId}`)) {
          return jsonRes({
            contractVersion: CONTRACT_VERSION,
            task,
            memberships: [],
            comments: [],
            attachments: [],
            followers: [],
            reactions: [],
            items: [],
            tasks: [],
            cycles: [],
            rules: [],
          });
        }
        return jsonRes({ contractVersion: CONTRACT_VERSION, items: [], tasks: [], cycles: [] });
      }),
    );

    const pane = new TaskPaneController({
      taskId: tskId,
      project,
      projects: [project],
      i18n: createI18n({ locale: "en" }),
      canWrite: true,
      currentUserId: usrId,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    document.body.appendChild(pane.element);
    await flush();

    const requestsBadge = pane.element.querySelector<HTMLElement>('[data-pane-group-badge="requests"]')!;
    expect(requestsBadge.hidden).toBe(true);
    expect(
      pane.element.querySelector<HTMLElement>('[data-pane-group="requests"]')!.dataset.hasItems,
    ).toBe("false");
    const fieldsBadge = pane.element.querySelector<HTMLElement>('[data-pane-group-badge="fields"]')!;
    expect(fieldsBadge.hidden).toBe(true);
    pane.destroy();
  });

  it("M3 & M4: move failure after mid-move SSE re-render re-enables controls, and clean SSE clears conflict banner", async () => {
    const win = installDom();
    const project1 = makeProject(prjId, "Alpha");
    const project2 = makeProject(prj2Id, "Beta");
    const taskV1 = makeTask({ version: 1, updatedAt: "2026-12-01T00:00:00.000Z" });
    const taskV2 = makeTask({ version: 2, updatedAt: "2026-12-01T00:01:00.000Z" });
    const taskV3 = makeTask({ version: 3, updatedAt: "2026-12-01T00:02:00.000Z" });

    let resolveMove!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST" && url.includes("/move")) {
          return new Promise<Response>((resolve) => {
            resolveMove = resolve;
          });
        }
        if (url.includes("/dependencies")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, blockers: [], blocking: [] });
        }
        if (url.includes("/approvals")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.includes("/due-change-requests")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [], changeSets: [] });
        }
        if (url.includes("/custom-fields")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, fields: [] });
        }
        if (url.includes("/github-links")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, links: [] });
        }
        if (url.includes("/similar")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.includes("/recurrence")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, recurrence: null });
        }
        if (url.includes("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        return jsonRes({
          contractVersion: CONTRACT_VERSION,
          task: taskV1,
          memberships: [],
          comments: [],
          attachments: [],
          followers: [],
          reactions: [],
          items: [],
          tasks: [],
          cycles: [],
          rules: [],
        });
      }),
    );

    const pane = new TaskPaneController({
      taskId: tskId,
      project: project1,
      projects: [project1, project2],
      i18n: createI18n({ locale: "en" }),
      canWrite: true,
      currentUserId: usrId,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    document.body.appendChild(pane.element);
    await flush();

    // Start cross-project move
    const moveSelect = pane.element.querySelector<HTMLSelectElement>("[data-task-pane-move-project]")!;
    moveSelect.value = prj2Id;
    moveSelect.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    const moveForm = pane.element.querySelector<HTMLFormElement>("[data-task-pane-move-form]")!;
    moveForm.dispatchEvent(
      new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
    );
    await flush();

    // Mid-move SSE update re-renders form while moving = true
    pane.handleRealtimeEvent({
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: "evt_1" as never,
      cursor: "1",
      workspaceId: wksId,
      projectId: prjId,
      eventType: "task.updated",
      taskId: tskId,
      task: taskV2,
      occurredAt: taskV2.updatedAt,
    });
    await flush();

    // Move API returns 409 conflict
    resolveMove(
      jsonRes(
        {
          contractVersion: CONTRACT_VERSION,
          error: {
            code: "VERSION_CONFLICT",
            messageKey: "error.versionConflict",
            details: { currentVersion: 2 },
          },
        },
        409,
      ),
    );
    await flush();

    // All previously locked controls are re-enabled
    expect(pane.element.querySelector<HTMLButtonElement>("[data-task-pane-move-submit]")!.disabled).toBe(false);
    expect(pane.element.querySelector<HTMLButtonElement>("[data-work-add]")!.disabled).toBe(false);
    expect(pane.element.querySelector<HTMLButtonElement>("[data-work-details]")!.disabled).toBe(false);
    expect(pane.element.querySelector<HTMLButtonElement>("[data-membership-add]")!.disabled).toBe(false);
    // Conflict banner is shown
    expect(pane.element.querySelector("[data-task-pane-conflict]")).not.toBeNull();

    // Clean SSE task.updated v3 clears the conflict banner (M4)
    pane.handleRealtimeEvent({
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: "evt_2" as never,
      cursor: "2",
      workspaceId: wksId,
      projectId: prjId,
      eventType: "task.updated",
      taskId: tskId,
      task: taskV3,
      occurredAt: taskV3.updatedAt,
    });
    await flush();
    expect(pane.element.querySelector("[data-task-pane-conflict]")).toBeNull();

    pane.destroy();
  });

  it("L4 & permissions: refreshMemberships failure keeps existing memberships, viewer has no add button, subtask marks single=false", async () => {
    installDom();
    const project1 = makeProject(prjId, "Alpha");
    const project2 = makeProject(prj2Id, "Beta");
    const parentTask = makeTask();
    let failRefresh = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/dependencies")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, blockers: [], blocking: [] });
        }
        if (url.includes("/approvals")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.includes("/due-change-requests")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [], changeSets: [] });
        }
        if (url.includes("/custom-fields")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, fields: [] });
        }
        if (url.includes("/github-links")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, links: [] });
        }
        if (url.includes("/similar")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.includes("/recurrence")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, recurrence: null });
        }
        if (url.includes("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (failRefresh) {
          return jsonRes({ error: { code: "INTERNAL", messageKey: "error.generic" } }, 500);
        }
        return jsonRes({
          contractVersion: CONTRACT_VERSION,
          task: parentTask,
          memberships: [
            {
              projectId: prj2Id,
              projectName: "Beta",
              sectionId: null,
              sectionName: null,
              createdAt: "2026-12-01T00:00:00.000Z",
              canEdit: true,
            },
          ],
          comments: [],
          attachments: [],
          followers: [],
          reactions: [],
          items: [],
          tasks: [],
          cycles: [],
          rules: [],
        });
      }),
    );

    const pane = new TaskPaneController({
      taskId: tskId,
      project: project1,
      projects: [project1, project2],
      i18n: createI18n({ locale: "en" }),
      canWrite: true,
      currentUserId: usrId,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    document.body.appendChild(pane.element);
    await flush();
    expect(
      pane.element.querySelector<HTMLElement>("[data-memberships]")!.dataset.membershipsSingle,
    ).toBe("false");

    // Failed refresh must keep existing multi-home membership state
    failRefresh = true;
    await pane.refreshMemberships();
    expect(
      pane.element.querySelector<HTMLElement>("[data-memberships]")!.dataset.membershipsSingle,
    ).toBe("false");
    pane.destroy();

    // Viewer on single-project task: single=true and no add button
    failRefresh = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/dependencies")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, blockers: [], blocking: [] });
        }
        if (url.includes("/approvals")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.includes("/due-change-requests")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [], changeSets: [] });
        }
        if (url.includes("/custom-fields")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, fields: [] });
        }
        if (url.includes("/github-links")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, links: [] });
        }
        if (url.includes("/similar")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.includes("/recurrence")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, recurrence: null });
        }
        if (url.includes("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        return jsonRes({
          contractVersion: CONTRACT_VERSION,
          task: parentTask,
          memberships: [],
          comments: [],
          attachments: [],
          followers: [],
          reactions: [],
          items: [],
          tasks: [],
          cycles: [],
          rules: [],
        });
      }),
    );

    const viewerProject = { ...project1, myRole: "viewer" as const };
    const viewerPane = new TaskPaneController({
      taskId: tskId,
      project: viewerProject,
      projects: [viewerProject],
      i18n: createI18n({ locale: "en" }),
      canWrite: false,
      currentUserId: usrId,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    document.body.appendChild(viewerPane.element);
    await flush();
    expect(
      viewerPane.element.querySelector<HTMLElement>("[data-memberships]")!.dataset.membershipsSingle,
    ).toBe("true");
    expect(viewerPane.element.querySelector("[data-membership-add]")).toBeNull();
    expect(viewerPane.element.querySelector("[data-subtask-add]")).toBeNull();
    expect(viewerPane.element.querySelector(".prood-task-pane-actions-section")).toBeNull();
    for (const action of ["copy", "move", "delete"]) {
      expect(viewerPane.element.querySelector(`[data-task-pane-more-${action}]`)).toBeNull();
    }
    viewerPane.destroy();

    // Subtask marks data-memberships-single="false"
    const childTask = makeTask({
      parentTaskId: "tsk_00000000000000000000000099" as TaskPublicId,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/dependencies")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, blockers: [], blocking: [] });
        }
        if (url.includes("/approvals")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, approvals: [] });
        }
        if (url.includes("/due-change-requests")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [], changeSets: [] });
        }
        if (url.includes("/custom-fields")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, fields: [] });
        }
        if (url.includes("/github-links")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, links: [] });
        }
        if (url.includes("/similar")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, items: [] });
        }
        if (url.includes("/recurrence")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, recurrence: null });
        }
        if (url.includes("/members")) {
          return jsonRes({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        return jsonRes({
          contractVersion: CONTRACT_VERSION,
          task: childTask,
          memberships: [],
          comments: [],
          attachments: [],
          followers: [],
          reactions: [],
          items: [],
          tasks: [],
          cycles: [],
          rules: [],
        });
      }),
    );

    const subtaskPane = new TaskPaneController({
      taskId: tskId,
      project: project1,
      projects: [project1],
      i18n: createI18n({ locale: "en" }),
      canWrite: true,
      currentUserId: usrId,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    document.body.appendChild(subtaskPane.element);
    await flush();
    expect(
      subtaskPane.element.querySelector<HTMLElement>("[data-memberships]")!.dataset.membershipsSingle,
    ).toBe("false");
    subtaskPane.destroy();
  });
});
