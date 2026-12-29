import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDto, ProjectDevSettingsResponse } from "@prood/contracts";
import type { ProjectId, StatusId, UserId, WorkspaceId } from "@prood/domain";
import { defaultProjectStatusSeeds } from "../../packages/application/src/work/projects-use-cases.js";
import { jaMessages } from "../../apps/web/src/i18n/ja.js";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { projectIconPicker } from "../../apps/web/src/project-icon-picker.js";
import { renderSettingsLayout } from "../../apps/web/src/settings/layout.js";
import { renderSettingsPanel } from "../../apps/web/src/settings-panel.js";
import { renderSidebarFooter } from "../../apps/web/src/sidebar-footer.js";

const WS = "wks_01J00000000000000000000001" as WorkspaceId;
const PRJ = "prj_01J00000000000000000000001" as ProjectId;
const STS_TODO = "sts_01J00000000000000000000001" as StatusId;
const USR = "usr_01J00000000000000000000001" as UserId;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function installDom() {
  const win = new Window({ url: "http://localhost/" });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevNode = globalThis.Node;
  const prevCustomElements = globalThis.customElements;
  globalThis.document = win.document as unknown as Document;
  globalThis.window = win as unknown as typeof globalThis.window;
  globalThis.HTMLElement = win.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Node = win.Node as unknown as typeof Node;
  globalThis.customElements = win.customElements as unknown as typeof customElements;
  cleanups.push(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.Node = prevNode;
    globalThis.customElements = prevCustomElements;
    void win.happyDOM.close();
  });
  return win;
}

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
    icon: "rocket",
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

describe("Phase 26.5 Batch 4: Japanese default statuses (UX-190j)", () => {
  it("returns Japanese names for ja/ja-JP and English defaults otherwise", () => {
    expect(defaultProjectStatusSeeds("ja").map((s) => s.name)).toEqual([
      "未着手",
      "進行中",
      "完了",
    ]);
    expect(defaultProjectStatusSeeds("ja-JP").map((s) => s.name)).toEqual([
      "未着手",
      "進行中",
      "完了",
    ]);
    expect(defaultProjectStatusSeeds("en").map((s) => s.name)).toEqual([
      "To Do",
      "In Progress",
      "Done",
    ]);
    expect(defaultProjectStatusSeeds("javascript").map((s) => s.name)).toEqual([
      "To Do",
      "In Progress",
      "Done",
    ]);
    expect(defaultProjectStatusSeeds(undefined).map((s) => s.name)).toEqual([
      "To Do",
      "In Progress",
      "Done",
    ]);
  });
});

describe("Phase 26.5 Batch 4: SVG project icon picker & 3-scope settings (UX-190i)", () => {
  it("renders CSP-safe SVG icon swatches and fires onChange on selection", () => {
    installDom();
    const i18n = createI18n();
    const onChange = vi.fn();
    const picker = projectIconPicker(i18n.t, "rocket", false, onChange);

    expect(picker.querySelectorAll("[style]").length).toBe(0);
    const rocket = picker.querySelector<HTMLButtonElement>('[data-proj-icon-option="rocket"]')!;
    const star = picker.querySelector<HTMLButtonElement>('[data-proj-icon-option="star"]')!;
    expect(rocket.getAttribute("aria-pressed")).toBe("true");
    expect(star.getAttribute("aria-pressed")).toBe("false");
    expect(rocket.querySelector("svg")).not.toBeNull();

    star.click();
    expect(onChange).toHaveBeenCalledWith("star");
    expect(star.getAttribute("aria-pressed")).toBe("true");
    expect(rocket.getAttribute("aria-pressed")).toBe("false");
  });

  it("requires confirmation before suspending an app and keeps rotation in the CLI", async () => {
    installDom();
    const { renderBusinessApps } = await import("../../apps/web/src/settings/business-apps.js");
    const app = { id: "app_test", displayName: "ERP", status: "active", version: 4,
      ownerId: USR, origin: "https://erp.example", operations: ["task.read"], projectIds: [PRJ],
      lastUsedAt: null, failures24h: 3 };
    const requests: unknown[] = [];
    const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      if (init?.method === "PATCH") {
        requests.push(JSON.parse(String(init.body)));
        app.status = "suspended";
      }
      return Response.json({ apps: [app] });
    });
    cleanups.push(() => mock.mockRestore());
    const root = renderBusinessApps(WS, USR, createI18n({ locale: "ja", catalogs: { ja: jaMessages } }));
    document.body.append(root);
    const click = (text: string) => Array.from(root.querySelectorAll("button"))
      .find(button => button.textContent === text)!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("task.read"));
    click("秘密値の発行・交換");
    expect(root.textContent).toContain("24時間");
    expect(root.querySelector("code")).toBeNull();
    click("CLI手順を表示");
    expect(root.querySelector("code")?.textContent).toContain(WS + " app_test 4");
    click("停止");
    expect(root.textContent).toContain("失効");
    expect(requests).toHaveLength(0);
    click("変更を確定");
    await vi.waitFor(() => expect(root.textContent).toContain("停止中"));
    expect(requests).toEqual([{ expectedVersion: 4, status: "suspended" }]);
    expect(root.textContent).not.toContain("秘密値の発行");
  });

  it("keeps drafts mounted and synchronizes the picker and navigation across lazy pages", () => {
    const win = installDom();
    const input = document.createElement("input");
    const actions = document.createElement("div");
    const section = () => document.createElement("div");
    const createCustomFields = vi.fn(section);
    const createAiSection = vi.fn(section);
    const onCategoryChange = vi.fn();
    const panel = renderSettingsLayout({
      category: "removed-category", i18n: createI18n(), onCategoryChange,
      workspaceError: "", projectNotice: "", projectError: "",
    }, {
      general: input, actions, lifecycle: null, projSection: section(),
      createCustomFields, wsSection: section(), templatesSection: section(),
      profileOooSection: section(), languageSection: null, delegationsSection: null,
      createAiSection, createBusinessApps: null, adminSection: null,
    });
    document.body.append(panel);
    const picker = panel.querySelector<HTMLSelectElement>(".prood-settings-picker")!;
    const choose = (id: string) => panel.querySelector<HTMLButtonElement>(
      '[data-settings-category="' + id + '"]')!.click();
    expect(picker.value).toBe("general");
    expect(createCustomFields).not.toHaveBeenCalled();
    expect(createAiSection).not.toHaveBeenCalled();
    input.value = "Unsaved name";
    choose("fields");
    expect(picker.value).toBe("fields");
    expect(actions.hidden).toBe(true);
    picker.value = "ai";
    picker.dispatchEvent(new win.Event("change") as unknown as Event);
    expect(panel.querySelector("[aria-current=page]")?.getAttribute("data-settings-category")).toBe("ai");
    choose("fields");
    choose("ai");
    choose("general");
    expect(createCustomFields).toHaveBeenCalledOnce();
    expect(createAiSection).toHaveBeenCalledOnce();
    expect(panel.querySelector("#settings-general input")).toBe(input);
    expect(input.value).toBe("Unsaved name");
    expect(actions.hidden).toBe(false);
    expect(onCategoryChange.mock.calls.flat()).toEqual(["fields", "ai", "fields", "ai", "general"]);
  });

  it("separates settings into project, personal, and workspace scopes and moves language to profile", () => {
    installDom();
    const i18n = createI18n();
    const panel = renderSettingsPanel({
      userId: USR,
      workspaceId: WS,
      workspaceRole: "admin",
      isInstanceAdmin: true,
      workspaceSettings: {
        workspaceId: WS,
        devProjectsEnabled: false,
        timezone: "UTC",
        version: 1,
      } as unknown as Parameters<typeof renderSettingsPanel>[0]["workspaceSettings"],
      project: makeProject(),
      devSettings: {
        projectId: PRJ,
        allowed: true,
        canManage: true,
        dev: null,
        statuses: [{ id: STS_TODO, name: "To Do", category: "todo", position: 0 }],
      } as unknown as ProjectDevSettingsResponse,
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
      onPrefixDraftChange: vi.fn(),
      onStartStatusDraftChange: vi.fn(),
      onWorkspaceDevDraftChange: vi.fn(),
      onSaveWorkspaceSettings: vi.fn(),
      onEnableDevProject: vi.fn(),
      onUpdateDevProjectSettings: vi.fn(),
      onUpdateProjectGeneral: vi.fn(),
      onSelectLocale: vi.fn(),
    });

    expect(panel.querySelector('[data-settings-category="business-apps"]')).not.toBeNull();
    expect(panel.querySelector('[data-settings-scope="project"]')).not.toBeNull();
    expect(panel.querySelector('[data-settings-scope="personal"]')).not.toBeNull();
    expect(panel.querySelector('[data-settings-scope="workspace"]')).not.toBeNull();
    expect(panel.querySelector("#settings-general [data-locale-option]")).toBeNull();
    expect(panel.querySelector("#settings-profile [data-locale-option]")).not.toBeNull();
    expect(panel.querySelector("#settings-general [data-proj-edit-icon]")).not.toBeNull();
  });
});

describe("Phase 26.5 Batch 4: sidebar footer theme toggle & login bootstrap tab (UX-190j)", () => {
  it("surfaces theme toggle directly in sidebar utility nav outside account popover", () => {
    installDom();
    const i18n = createI18n();
    const themeToggle = document.createElement("button");
    themeToggle.setAttribute("data-theme-toggle", "true");
    const footer = renderSidebarFooter({
      i18n,
      role: "member",
      projects: [],
      activeProjectId: null,
      pendingDevRetry: false,
      newProjectOpen: false,
      newProjectName: "",
      newProjectVisibility: "workspace",
      newProjectEnableDev: false,
      newProjectPrefix: "",
      creatingProject: false,
      newProjectError: "",
      workspaceDevEnabled: false,
      sidebarWidth: 240,
      sidebarCollapsed: false,
      themeToggle,
      onSelectView: vi.fn(),
      onToggleNewProject: vi.fn(),
      onSelectProject: vi.fn(),
      onNewProjectSubmit: vi.fn(),
      onCancelNewProject: vi.fn(),
      onNameChange: vi.fn(),
      onVisibilityChange: vi.fn(),
      onDevToggle: vi.fn(),
      onPrefixChange: vi.fn(),
      onToggleSidebar: vi.fn(),
      onSidebarWidthChange: vi.fn(),
      onSidebarWidthCommit: vi.fn(),
    })!;

    expect(footer.querySelector(".prood-sidebar-utility-nav [data-theme-toggle]")).not.toBeNull();
    expect(footer.querySelector("[data-sidebar-account-menu] [data-theme-toggle]")).toBeNull();
  });

  it("hides bootstrap tab when bootstrapRequired is false and shows it when true", async () => {
    installDom();
    vi.resetModules();
    const { ProodLoginFormElement } = await import("../../apps/web/src/login-form.js");
    if (!customElements.get("prood-login-form")) {
      customElements.define("prood-login-form", ProodLoginFormElement);
    }
    const form = document.createElement("prood-login-form") as InstanceType<typeof ProodLoginFormElement>;
    form.setAuthProfile({
      profile: "standalone",
      localPasswordLoginEnabled: true,
      oidcLoginPath: null,
      breakGlassEnabled: false,
      bootstrapRequired: false,
    });
    expect(form.querySelector('[data-auth-mode-tab="bootstrap"]')).toBeNull();
    expect(form.querySelector('[data-auth-mode-tab="sign-in"]')).not.toBeNull();

    // If user somehow switched to bootstrap mode before profile arrived, redirect to sign-in.
    form.setAuthMode("bootstrap");
    expect(form.getAuthMode()).toBe("sign-in");
    expect(form.querySelector("[data-auth-notice]")).not.toBeNull();

    form.setAuthProfile({
      profile: "standalone",
      localPasswordLoginEnabled: true,
      oidcLoginPath: null,
      breakGlassEnabled: false,
      bootstrapRequired: true,
    });
    expect(form.querySelector('[data-auth-mode-tab="bootstrap"]')).not.toBeNull();
  });
});
