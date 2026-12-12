import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import type { ProjectDto } from "@prood/contracts";
import {
  isProjectColor,
  isProjectHealthStatus,
  isUserFavoriteTargetType,
  isValidProjectIcon,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { shellJaMessages } from "../../apps/web/src/i18n/shell-ja.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { viewsJaMessages } from "../../apps/web/src/i18n/views-ja.js";
import { renderProjectSidebar } from "../../apps/web/src/project-sidebar.js";
import { renderSettingsPanel } from "../../apps/web/src/settings-panel.js";

const WS_ID = "wks_00000000000000000000000001" as WorkspaceId;
const PRJ_1 = "prj_00000000000000000000000001" as ProjectId;
const PRJ_2 = "prj_00000000000000000000000002" as ProjectId;
const PRJ_ARCH = "prj_00000000000000000000000003" as ProjectId;
const STS_1 = "sts_00000000000000000000000001" as StatusId;
const TSK_1 = "tsk_00000000000000000000000001" as TaskPublicId;
const USR_1 = "usr_00000000000000000000000001" as UserId;

function makeProject(overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: PRJ_1,
    workspaceId: WS_ID,
    kind: "general",
    visibility: "workspace",
    name: "Roadmap Alpha",
    description: "Core delivery plan",
    color: "indigo",
    icon: "rocket",
    projectStatus: "on_track",
    archivedAt: null,
    deletedAt: null,
    version: 2,
    statuses: [
      {
        id: STS_1,
        projectId: PRJ_1,
        name: "To Do",
        category: "todo",
        position: 0,
      },
    ],
    devSettings: null,
    myRole: "admin",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function setupI18n(locale: "en" | "ja" = "en") {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  (globalThis as unknown as { document: Document }).document =
    win.document as unknown as Document;
  return createI18n({
    locale,
    catalogs: {
      en: { ...shellEnMessages, ...viewsEnMessages },
      ja: { ...shellJaMessages, ...viewsJaMessages },
    },
  });
}

describe("Stage 5A PR 34 domain validators and Web UI", () => {
  it("validates project colors, health statuses, icons, and favorite target types", () => {
    expect(isProjectHealthStatus("on_track")).toBe(true);
    expect(isProjectHealthStatus("dropped")).toBe(true);
    expect(isProjectHealthStatus("paused")).toBe(false);

    expect(isProjectColor("emerald")).toBe(true);
    expect(isProjectColor("#ff0000")).toBe(false);

    expect(isValidProjectIcon("rocket_2")).toBe(true);
    expect(isValidProjectIcon("<svg>")).toBe(false);
    expect(isValidProjectIcon("a".repeat(33))).toBe(false);

    expect(isUserFavoriteTargetType("project")).toBe(true);
    expect(isUserFavoriteTargetType("task")).toBe(true);
    expect(isUserFavoriteTargetType("note")).toBe(false);
  });

  it("separates project and task favorites from the archive and omits recents", () => {
    const i18n = setupI18n("en");
    const onToggleFavorite = vi.fn();
    const onRestore = vi.fn();
    const onOpenFav = vi.fn();

    const sidebar = renderProjectSidebar({
      i18n,
      role: "admin",
      projects: [
        makeProject(),
        makeProject({
          id: PRJ_2,
          name: "Backlog",
          color: "rose",
          projectStatus: "at_risk",
        }),
      ],
      activeProjectId: PRJ_1,
      pendingDevRetry: false,
      newProjectOpen: false,
      newProjectName: "",
      newProjectVisibility: "workspace",
      newProjectEnableDev: false,
      newProjectPrefix: "",
      creatingProject: false,
      newProjectError: "",
      workspaceDevEnabled: false,
      onToggleNewProject: () => {},
      onSelectProject: () => {},
      onNewProjectSubmit: () => {},
      onCancelNewProject: () => {},
      onNameChange: () => {},
      onVisibilityChange: () => {},
      onDevToggle: () => {},
      onPrefixChange: () => {},
      favorites: [
        {
          targetType: "project",
          targetId: PRJ_1,
          projectId: PRJ_1,
          title: "Roadmap Alpha",
          color: "indigo",
          icon: "rocket",
          projectStatus: "on_track",
          issueKey: null,
          position: 0,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        {
          targetType: "task",
          targetId: TSK_1,
          projectId: PRJ_1,
          title: "Launch checklist",
          color: "indigo",
          icon: "rocket",
          projectStatus: "on_track",
          issueKey: "PRD-7",
          position: 1,
          createdAt: "2026-12-02T00:00:00.000Z",
        },
      ],
      archivedProjects: [
        makeProject({
          id: PRJ_ARCH,
          name: "Old Release",
          archivedAt: "2026-12-03T00:00:00.000Z",
        }),
      ],
      showArchivedProjects: true,
      onToggleFavorite,
      onOpenFavorite: onOpenFav,
      onToggleArchivedProjects: () => {},
      onRestoreArchivedProject: onRestore,
    });

    expect(
      sidebar.querySelector('[data-sidebar-favorites] [data-favorite-item]')?.textContent,
    ).toContain("Roadmap Alpha");
    expect(sidebar.querySelector("[data-sidebar-recents]")).toBeNull();
    expect(sidebar.querySelectorAll("[data-sidebar-favorites] [data-favorite-item]")).toHaveLength(1);
    const task = sidebar.querySelector<HTMLButtonElement>(
      `[data-sidebar-task-favorites] [data-favorite-item="${TSK_1}"]`,
    )!;
    expect(task.textContent).toContain("PRD-7 Launch checklist");
    task.click();
    expect(onOpenFav).toHaveBeenCalledWith(expect.objectContaining({ targetId: TSK_1 }));
    expect(
      sidebar.querySelector(`[data-project-id="${PRJ_2}"] [data-project-color="rose"]`),
    ).not.toBeNull();

    const favBtn = sidebar.querySelector<HTMLButtonElement>(
      `[data-project-favorite-toggle="${PRJ_1}"]`,
    )!;
    expect(favBtn.getAttribute("aria-pressed")).toBe("true");
    favBtn.click();
    expect(onToggleFavorite).toHaveBeenCalledWith("project", PRJ_1, true);

    sidebar
      .querySelector<HTMLButtonElement>(`[data-restore-project="${PRJ_ARCH}"]`)!
      .click();
    expect(onRestore).toHaveBeenCalledWith(PRJ_ARCH);
  });

  it("renders project general & lifecycle controls in Settings for admins and locks edits for members", () => {
    const i18n = setupI18n("ja");
    const onSaveGeneral = vi.fn();
    const onArchive = vi.fn();
    const onClone = vi.fn();

    const adminPanel = renderSettingsPanel({
      userId: USR_1,
      workspaceRole: "admin",
      workspaceId: WS_ID,
      workspaceSettings: {
        workspaceId: WS_ID,
        defaultLocale: "ja",
        devProjectsEnabled: false,
        timezone: "Asia/Tokyo",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      project: makeProject(),
      devSettings: {
        contractVersion: 1,
        allowed: false,
        canManage: true,
        dev: null,
        statuses: [],
      },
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
      onProjectGeneralDraftChange: () => {},
      onUpdateProjectGeneral: onSaveGeneral,
      onCloneIncludeTasksChange: () => {},
      onCloneProject: onClone,
      onArchiveProject: onArchive,
      onConfirmDeleteProject: () => {},
    });

    const saveBtn = adminPanel.querySelector<HTMLButtonElement>("[data-proj-edit-save]")!;
    expect(saveBtn.disabled).toBe(false);
    adminPanel.querySelector<HTMLButtonElement>("[data-proj-clone-btn]")!.click();
    expect(onClone).toHaveBeenCalledTimes(1);
    adminPanel.querySelector<HTMLButtonElement>("[data-proj-archive-btn]")!.click();
    expect(onArchive).toHaveBeenCalledTimes(1);

    const memberPanel = renderSettingsPanel({
      userId: USR_1,
      workspaceRole: "member",
      workspaceId: WS_ID,
      workspaceSettings: {
        workspaceId: WS_ID,
        defaultLocale: "ja",
        devProjectsEnabled: false,
        timezone: "Asia/Tokyo",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      project: makeProject({ myRole: "member" }),
      devSettings: {
        contractVersion: 1,
        allowed: false,
        canManage: false,
        dev: null,
        statuses: [],
      },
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
      onProjectGeneralDraftChange: () => {},
      onUpdateProjectGeneral: onSaveGeneral,
      onCloneIncludeTasksChange: () => {},
      onCloneProject: onClone,
      onArchiveProject: onArchive,
      onConfirmDeleteProject: () => {},
    });

    expect(
      memberPanel.querySelector<HTMLButtonElement>("[data-proj-edit-save]")?.disabled,
    ).toBe(true);
    expect(memberPanel.querySelector("[data-proj-archive-btn]")).toBeNull();
    expect(
      memberPanel.querySelector<HTMLButtonElement>("[data-proj-clone-btn]")?.disabled,
    ).toBe(false);
  });
});
