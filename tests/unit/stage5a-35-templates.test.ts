import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import type {
  ProjectDto,
  ProjectTemplateDto,
  TaskDto,
  TaskTemplateDto,
} from "@prood/contracts";
import {
  MAX_TASK_TEMPLATE_SUBTASKS,
  MAX_TEMPLATE_OFFSET_DAYS,
  validateProjectTemplatePayload,
  validateTaskTemplatePayload,
  type ProjectId,
  type ProjectTemplateId,
  type StatusId,
  type TaskTemplateId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { shellJaMessages } from "../../apps/web/src/i18n/shell-ja.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { viewsJaMessages } from "../../apps/web/src/i18n/views-ja.js";
import {
  deleteProjectTemplate,
  deleteTaskTemplate,
} from "../../apps/web/src/api.js";
import { renderNewProjectForm } from "../../apps/web/src/project-form.js";
import { renderSettingsPanel } from "../../apps/web/src/settings-panel.js";
import { renderTaskListView } from "../../apps/web/src/task-list.js";

const WS_ID = "wks_00000000000000000000000001" as WorkspaceId;
const PRJ_1 = "prj_00000000000000000000000001" as ProjectId;
const STS_1 = "sts_00000000000000000000000001" as StatusId;
const USR_1 = "usr_00000000000000000000000001" as UserId;
const USR_2 = "usr_00000000000000000000000002" as UserId;
const TTM_1 = "ttm_00000000000000000000000001" as TaskTemplateId;
const PTM_1 = "ptm_00000000000000000000000001" as ProjectTemplateId;

function setupDom(locale: "en" | "ja" = "en") {
  const win = new Window();
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
  });
  const en = { ...shellEnMessages, ...viewsEnMessages };
  const ja = { ...shellJaMessages, ...viewsJaMessages };
  return createI18n({ locale, catalogs: { en, ja } });
}

function makeProject(overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: PRJ_1,
    workspaceId: WS_ID,
    kind: "general",
    visibility: "workspace",
    name: "Roadmap Alpha",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    statuses: [
      { id: STS_1, projectId: PRJ_1, name: "To Do", category: "todo", position: 0 },
    ],
    devSettings: null,
    myRole: "admin",
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeTaskTemplate(overrides: Partial<TaskTemplateDto> = {}): TaskTemplateDto {
  return {
    id: TTM_1,
    workspaceId: WS_ID,
    projectId: PRJ_1,
    name: "Release Checklist",
    description: "Pre-release steps",
    payload: {
      title: "Verify release candidate",
      description: "Run full smoke checks",
      taskKind: "task",
      progress: 0,
      statusCategory: "todo",
      startOffsetDays: 0,
      dueOffsetDays: 3,
      subtasks: [
        {
          title: "Tag release",
          description: "",
          taskKind: "task",
          dueOffsetDays: 2,
        },
      ],
    },
    version: 1,
    createdByUserId: USR_1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeProjectTemplate(
  overrides: Partial<ProjectTemplateDto> = {},
): ProjectTemplateDto {
  return {
    id: PTM_1,
    workspaceId: WS_ID,
    name: "Sprint Starter",
    description: "Standard 2-week sprint structure",
    visibility: "workspace",
    payload: {
      kind: "general",
      visibility: "workspace",
      description: "Sprint setup",
      color: "blue",
      icon: "rocket",
      projectStatus: "on_track",
      statuses: [
        { name: "Backlog", category: "todo" },
        { name: "Active", category: "in_progress" },
        { name: "Done", category: "done" },
      ],
      sections: [{ name: "Week 1" }, { name: "Week 2" }],
      tasks: [],
    },
    version: 1,
    latestVersion: 1,
    createdByUserId: USR_1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("Stage 5A PR 35: Template domain validation & Web UI", () => {
  it("validates task template payloads and rejects invalid bounds or start > due", () => {
    const valid = validateTaskTemplatePayload({
      title: "  Bug Triage  ",
      description: "Inspect incoming report",
      taskKind: "task",
      progress: 25,
      statusCategory: "in_progress",
      startOffsetDays: 1,
      dueOffsetDays: 5,
      subtasks: [{ title: "Repro locally", dueOffsetDays: 2 }],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.title).toBe("Bug Triage");
      expect(valid.value.subtasks[0]?.title).toBe("Repro locally");
    }

    expect(
      validateTaskTemplatePayload({
        title: "Invalid range",
        startOffsetDays: 5,
        dueOffsetDays: 2,
      }).ok,
    ).toBe(false);

    expect(
      validateTaskTemplatePayload({
        title: "Out of bounds offset",
        dueOffsetDays: MAX_TEMPLATE_OFFSET_DAYS + 1,
      }).ok,
    ).toBe(false);

    expect(
      validateTaskTemplatePayload({
        title: "Too many subtasks",
        subtasks: Array.from({ length: MAX_TASK_TEMPLATE_SUBTASKS + 1 }, (_, i) => ({
          title: `Sub ${i}`,
        })),
      }).ok,
    ).toBe(false);

    expect(
      validateTaskTemplatePayload({
        title: "Unknown key",
        bogus: true,
      }).ok,
    ).toBe(false);
  });

  it("validates project template payloads cleanly", () => {
    const valid = validateProjectTemplatePayload({
      description: "Quarterly plan",
      color: "indigo",
      icon: "rocket",
      statuses: [
        { name: "Todo", category: "todo" },
        { name: "Done", category: "done" },
      ],
      sections: [{ name: "Phase 1" }],
      tasks: [
        {
          title: "Kickoff",
          sectionName: "Phase 1",
          statusName: "Todo",
          startOffsetDays: 0,
          dueOffsetDays: 4,
          subtasks: [{ title: "Invite stakeholders" }],
        },
      ],
    });
    expect(valid.ok).toBe(true);

    expect(
      validateProjectTemplatePayload({
        statuses: [
          { name: "Same", category: "todo" },
          { name: "same", category: "done" },
        ],
      }).ok,
    ).toBe(false);

    expect(
      validateProjectTemplatePayload({
        extraKey: 1,
      }).ok,
    ).toBe(false);
  });

  it("renders project template selector in NewProjectForm and task template apply bar in TaskListView", () => {
    const i18n = setupDom("en");
    const onTemplateChange = vi.fn();
    const form = renderNewProjectForm({
      i18n,
      name: "",
      visibility: "workspace",
      enableDev: false,
      prefix: "",
      creating: false,
      error: "",
      pendingDevRetry: false,
      showDevOptions: false,
      projectTemplates: [makeProjectTemplate()],
      selectedTemplateId: "",
      onTemplateChange,
      onNameChange: () => {},
      onVisibilityChange: () => {},
      onDevToggle: () => {},
      onPrefixChange: () => {},
      onSubmit: () => {},
      onCancel: () => {},
    });
    const select = form.querySelector<HTMLSelectElement>(
      "[data-new-project-template]",
    )!;
    expect(select).not.toBeNull();
    expect(select.options).toHaveLength(2);
    select.value = PTM_1;
    select.dispatchEvent(new window.Event("change"));
    expect(onTemplateChange).toHaveBeenCalledWith(PTM_1);

    const onApplyTaskTemplate = vi.fn();
    const renderList = () => renderTaskListView({
      project: makeProject(),
      tasks: [] as TaskDto[],
      i18n,
      draftTitle: "",
      draftStatusId: STS_1,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      taskTemplates: [makeTaskTemplate()],
      selectedTaskTemplateId: TTM_1,
      onApplyTaskTemplate,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
    });
    renderList().querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    const applyBtn = renderList().querySelector<HTMLButtonElement>(
      "[data-apply-task-template-btn]",
    )!;
    expect(applyBtn).not.toBeNull();
    applyBtn.click();
    expect(onApplyTaskTemplate).toHaveBeenCalledWith(TTM_1);
  });

  it("enforces role-aligned template delete & create controls in SettingsPanel", () => {
    const i18n = setupDom("ja");
    const tplByUser1 = makeTaskTemplate({ createdByUserId: USR_1, projectId: PRJ_1 });
    const tplByWs = makeProjectTemplate({ createdByUserId: USR_1 });

    // Viewer project role + viewer workspace role -> no creation forms or delete buttons
    const viewerPanel = renderSettingsPanel({
      userId: USR_2,
      workspaceRole: "viewer",
      workspaceId: WS_ID,
      workspaceSettings: null,
      project: makeProject({ myRole: "viewer" }),
      devSettings: null,
      i18n,
      savingWorkspace: false,
      savingProject: false,
      workspaceNotice: "",
      workspaceError: "",
      projectNotice: "",
      projectError: "",
      prefixDraft: "",
      startStatusDraft: "",
      workspaceDevDraft: null,
      onPrefixDraftChange: () => {},
      onStartStatusDraftChange: () => {},
      onWorkspaceDevDraftChange: () => {},
      onSaveWorkspaceSettings: () => {},
      onEnableDevProject: () => {},
      onUpdateDevProjectSettings: () => {},
      taskTemplates: [tplByUser1],
      projectTemplates: [tplByWs],
      onCreateTaskTemplate: () => {},
      onDeleteTaskTemplate: () => {},
      onCreateProjectTemplateFromActive: () => {},
      onDeleteProjectTemplate: () => {},
    });
    expect(viewerPanel.querySelector("[data-task-template-form]")).toBeNull();
    expect(viewerPanel.querySelector("[data-project-template-form]")).toBeNull();
    expect(viewerPanel.querySelector(`[data-delete-task-template="${TTM_1}"]`)).toBeNull();
    expect(viewerPanel.querySelector(`[data-delete-project-template="${PTM_1}"]`)).toBeNull();

    // Workspace admin who is only a project member on PRJ_1 still cannot delete USR_1's project-scoped task template
    const wsAdminButProjMemberPanel = renderSettingsPanel({
      userId: USR_2,
      workspaceRole: "admin",
      workspaceId: WS_ID,
      workspaceSettings: null,
      project: makeProject({ myRole: "member" }),
      devSettings: null,
      i18n,
      savingWorkspace: false,
      savingProject: false,
      workspaceNotice: "",
      workspaceError: "",
      projectNotice: "",
      projectError: "",
      prefixDraft: "",
      startStatusDraft: "",
      workspaceDevDraft: null,
      onPrefixDraftChange: () => {},
      onStartStatusDraftChange: () => {},
      onWorkspaceDevDraftChange: () => {},
      onSaveWorkspaceSettings: () => {},
      onEnableDevProject: () => {},
      onUpdateDevProjectSettings: () => {},
      taskTemplates: [tplByUser1],
      projectTemplates: [tplByWs],
      onCreateTaskTemplate: () => {},
      onDeleteTaskTemplate: () => {},
      onCreateProjectTemplateFromActive: () => {},
      onDeleteProjectTemplate: () => {},
    });
    expect(
      wsAdminButProjMemberPanel.querySelector("[data-task-template-form]"),
    ).not.toBeNull();
    expect(
      wsAdminButProjMemberPanel.querySelector(`[data-delete-task-template="${TTM_1}"]`),
    ).toBeNull();
    expect(
      wsAdminButProjMemberPanel.querySelector(`[data-delete-project-template="${PTM_1}"]`),
    ).not.toBeNull();
  });

  it("sends expectedVersion in the JSON body for deleteTaskTemplate and deleteProjectTemplate", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ deleted: true, templateId: TTM_1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      await deleteTaskTemplate(TTM_1, 3);
      await deleteProjectTemplate(PTM_1, 4);
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(calls).toEqual([
      {
        url: `/api/v1/task-templates/${TTM_1}`,
        method: "DELETE",
        body: JSON.stringify({ expectedVersion: 3 }),
      },
      {
        url: `/api/v1/project-templates/${PTM_1}`,
        method: "DELETE",
        body: JSON.stringify({ expectedVersion: 4 }),
      },
    ]);
  });
});
