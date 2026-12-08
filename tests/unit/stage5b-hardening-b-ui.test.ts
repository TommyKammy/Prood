// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_VERSION, type CustomFieldDefinitionDto, type ProjectDto, type TaskDto, type UserProfileDto } from "@prood/contracts";
import type { CustomFieldId, ProjectId, StatusId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { applyRealtimeChangeToTasks } from "../../apps/web/src/realtime.js";
import { renderSettingsPanel } from "../../apps/web/src/settings-panel.js";
import { renderTaskListView, resetTaskListState } from "../../apps/web/src/task-list.js";

const wsId = "wks_01hqw4k0g5j9z0000000000001" as WorkspaceId;
const prjId = "prj_01hqw4k0g5j9z0000000000001" as ProjectId;
const prjId2 = "prj_01hqw4k0g5j9z0000000000002" as ProjectId;
const usrId = "usr_01hqw4k0g5j9z0000000000001" as UserId;
const stsTodo = "sts_01hqw4k0g5j9z0000000000001" as StatusId;
const cfTextId = "cfd_01hqw4k0g5j9z0000000000001" as CustomFieldId;

function makeProject(overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: prjId,
    workspaceId: wsId,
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
    statuses: [
      { id: stsTodo, projectId: prjId, name: "Todo", category: "todo", position: 0 },
    ],
    devSettings: null,
    myRole: "admin",
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_01hqw4k0g5j9z0000000000001" as TaskPublicId,
    workspaceId: wsId,
    projectId: prjId,
    effectiveProjectId: prjId,
    parentTaskId: null,
    statusId: stsTodo,
    sectionId: null,
    issueKey: "COR-1",
    branchName: null,
    title: "Sample Task",
    description: "",
    assigneeId: null,
    createdBy: usrId,
    startOn: null,
    dueOn: null,
    completedAt: null,
    sortOrder: "00010",
    position: 0,
    version: 1,
    taskKind: "task",
    progress: 0,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  resetTaskListState();
  document.body.replaceChildren();
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("Stage 5B Hardening-5Bb Web UI hardening", () => {
  it("renders Profile & OOO in projectless workspace Settings, reacts live to SSE without loading flash, protects dirty drafts, and defers IME composition renders", async () => {
    let profileFetchCount = 0;
    let currentDisplayName = "Alice Initial";
    let currentBio = "Initial Bio";
    const makeProfile = (): UserProfileDto => ({
      id: usrId,
      email: "alice@example.com",
      displayName: currentDisplayName,
      title: "Staff Eng",
      department: "Platform",
      bio: currentBio,
      timezone: "Asia/Tokyo",
      avatarColor: "blue",
      outOfOffice: {
        enabled: false,
        startsAt: null,
        endsAt: null,
        message: null,
        status: "off",
        delegatedToUserId: null,
        delegatedToDisplayName: null,
        delegationId: null,
      },
      updatedAt: "2026-12-08T00:00:00.000Z",
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/me/profile")) {
        profileFetchCount += 1;
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, profile: makeProfile() }),
          { status: 200 },
        );
      }
      if (url.includes("/members")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            members: [
              {
                userId: usrId,
                email: "alice@example.com",
                displayName: currentDisplayName,
                role: "admin",
                disabledAt: null,
                createdAt: "2026-12-08T00:00:00.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/approval-delegations")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, granted: [], received: [] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ contractVersion: CONTRACT_VERSION }), {
        status: 200,
      });
    }) as typeof fetch;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
    });

    const i18n = createI18n();
    const settingsEl = renderSettingsPanel({
      userId: usrId,
      workspaceRole: "admin",
      workspaceId: wsId,
      workspaceSettings: {
        workspaceId: wsId,
        timezone: "UTC",
        defaultLocale: "en",
        devProjectsEnabled: false,
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
      project: null,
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
      workspaceDevDraft: false,
      onPrefixDraftChange: () => undefined,
      onStartStatusDraftChange: () => undefined,
      onWorkspaceDevDraftChange: () => undefined,
      onSaveWorkspaceSettings: () => undefined,
      onEnableDevProject: () => undefined,
      onUpdateDevProjectSettings: () => undefined,
    });
    document.body.appendChild(settingsEl);

    await new Promise((r) => setTimeout(r, 25));
    const profileSection = settingsEl.querySelector<HTMLElement>(
      "[data-profile-ooo-section]",
    );
    expect(profileSection).not.toBeNull();
    expect(profileFetchCount).toBe(1);

    const displayNameEl = settingsEl.querySelector<HTMLInputElement>(
      "[data-profile-display-name]",
    )!;
    const bioEl = settingsEl.querySelector<HTMLTextAreaElement>("[data-profile-bio]")!;
    expect(displayNameEl.value).toBe("Alice Initial");

    // 1) Clean form live-updates on prood:admin-refresh without loading flash
    currentDisplayName = "Alice From Tab A";
    currentBio = "Updated Bio";
    document.dispatchEvent(new CustomEvent("prood:admin-refresh"));
    // Immediately after dispatch, form stays mounted (no loading replacement)
    expect(
      settingsEl.querySelector("[data-profile-display-name]"),
    ).not.toBeNull();
    await new Promise((r) => setTimeout(r, 25));
    expect(profileFetchCount).toBe(2);
    expect(
      settingsEl.querySelector<HTMLInputElement>("[data-profile-display-name]")!.value,
    ).toBe("Alice From Tab A");
    expect(
      settingsEl.querySelector<HTMLTextAreaElement>("[data-profile-bio]")!.value,
    ).toBe("Updated Bio");

    // 2) Dirty draft & Japanese IME composition protection against incoming SSE refresh
    const dirtyNameInput = settingsEl.querySelector<HTMLInputElement>(
      "[data-profile-display-name]",
    )!;
    dirtyNameInput.focus();
    dirtyNameInput.value = "Draft Under Composition";
    dirtyNameInput.dispatchEvent(new Event("input"));

    profileSection!.dispatchEvent(new Event("compositionstart"));
    currentDisplayName = "Alice Overwrite From Server";
    document.dispatchEvent(new CustomEvent("prood:admin-refresh"));
    await new Promise((r) => setTimeout(r, 25));

    // DOM was NOT replaced during active composition
    expect(
      settingsEl.querySelector<HTMLInputElement>("[data-profile-display-name]"),
    ).toBe(dirtyNameInput);

    profileSection!.dispatchEvent(new Event("compositionend"));
    expect(
      settingsEl.querySelector<HTMLInputElement>("[data-profile-display-name]")!.value,
    ).toBe("Draft Under Composition");
    // Check label/control ID pairing too
    expect(bioEl.id).toBe("prood-profile-bio");
  });

  it("gates CustomFieldsSettingsSection read-only when project is archived", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/approval-delegations")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, granted: [], received: [] }),
          { status: 200 },
        );
      }
      if (url.includes("/members")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, members: [] }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v1/me/profile")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            profile: {
              id: usrId,
              email: "alice@example.com",
              displayName: "Alice",
              title: null,
              department: null,
              bio: null,
              timezone: null,
              avatarColor: null,
              outOfOffice: {
                enabled: false,
                startsAt: null,
                endsAt: null,
                message: null,
                status: "off",
                delegatedToUserId: null,
                delegatedToDisplayName: null,
                delegationId: null,
              },
              updatedAt: "2026-12-08T00:00:00.000Z",
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ contractVersion: CONTRACT_VERSION, fields: [] }),
        { status: 200 },
      );
    }) as typeof fetch;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
    });

    const i18n = createI18n();
    const archivedProj = makeProject({
      archivedAt: "2026-12-08T01:00:00.000Z",
      myRole: "admin",
    });
    const settingsEl = renderSettingsPanel({
      userId: usrId,
      workspaceRole: "admin",
      workspaceId: wsId,
      workspaceSettings: {
        workspaceId: wsId,
        timezone: "UTC",
        defaultLocale: "en",
        devProjectsEnabled: false,
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
      project: archivedProj,
      devSettings: {
        contractVersion: CONTRACT_VERSION,
        project: archivedProj,
        statuses: archivedProj.statuses,
        canManage: true,
        allowed: true,
        devSettings: null,
      } as never,
      i18n,
      savingWorkspace: false,
      savingProject: false,
      workspaceNotice: "",
      workspaceError: "",
      projectNotice: "",
      projectError: "",
      prefixDraft: "",
      startStatusDraft: "",
      workspaceDevDraft: false,
      onPrefixDraftChange: () => undefined,
      onStartStatusDraftChange: () => undefined,
      onWorkspaceDevDraftChange: () => undefined,
      onSaveWorkspaceSettings: () => undefined,
      onEnableDevProject: () => undefined,
      onUpdateDevProjectSettings: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settingsEl.querySelector("[data-cf-create-form]")).toBeNull();
  });

  it("patches task.custom_fields.updated in-place and preserves required custom-field create drafts across re-renders", () => {
    const t1 = makeTask({ customFields: { [cfTextId]: "OldValue" } });
    const tUpdated = makeTask({
      version: 2,
      customFields: { [cfTextId]: "LivePatchedValue" },
    });
    const applied = applyRealtimeChangeToTasks([t1], prjId, {
      contractVersion: CONTRACT_VERSION,
      type: "change",
      cursor: "10",
      eventId: "evt_01hqw4k0g5j9z0000000000010",
      workspaceId: wsId,
      projectId: prjId,
      eventType: "task.custom_fields.updated",
      taskId: t1.id,
      occurredAt: "2026-12-08T00:05:00.000Z",
      task: tUpdated,
    });
    expect(applied.changed).toBe(true);
    expect(applied.tasks[0]!.customFields).toEqual({
      [cfTextId]: "LivePatchedValue",
    });

    const reqCf: CustomFieldDefinitionDto = {
      id: cfTextId,
      workspaceId: wsId,
      projectId: prjId,
      name: "Customer",
      description: "",
      fieldType: "text",
      required: true,
      options: [],
      position: 0,
      version: 1,
      deletedAt: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };
    const i18n = createI18n();
    const project = makeProject();
    const submitSpy = vi.fn();

    const firstRender = renderTaskListView({
      project,
      tasks: applied.tasks,
      customFields: [reqCf],
      i18n,
      draftTitle: "New Bug",
      draftStatusId: stsTodo,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: () => undefined,
      onSubmitCreate: submitSpy,
    });
    const cfInput1 = firstRender.querySelector<HTMLInputElement>(
      `[data-create-cf-input="${cfTextId}"]`,
    )!;
    cfInput1.value = "Acme Corp";
    cfInput1.dispatchEvent(new Event("input"));

    // Simulate incoming SSE task re-render while typing create form
    const secondRender = renderTaskListView({
      project,
      tasks: applied.tasks,
      customFields: [reqCf],
      i18n,
      draftTitle: "New Bug",
      draftStatusId: stsTodo,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: () => undefined,
      onSubmitCreate: submitSpy,
    });
    const cfInput2 = secondRender.querySelector<HTMLInputElement>(
      `[data-create-cf-input="${cfTextId}"]`,
    )!;
    expect(cfInput2.value).toBe("Acme Corp");

    // Switching projects clears the create CF draft
    const otherProjRender = renderTaskListView({
      project: makeProject({ id: prjId2 }),
      tasks: [],
      customFields: [reqCf],
      i18n,
      draftTitle: "",
      draftStatusId: "",
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: () => undefined,
      onSubmitCreate: submitSpy,
    });
    expect(
      otherProjRender.querySelector<HTMLInputElement>(
        `[data-create-cf-input="${cfTextId}"]`,
      )!.value,
    ).toBe("");
  });
});
