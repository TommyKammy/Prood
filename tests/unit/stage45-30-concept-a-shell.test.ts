import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceInvitationDto,
  WorkspaceSearchItemDto,
} from "@prood/contracts";
import type {
  InvitationId,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import { createI18n } from "@prood/web/i18n";
import { enMessages } from "../../apps/web/src/i18n/en.js";
import { jaMessages } from "../../apps/web/src/i18n/ja.js";
import { InviteModalController } from "../../apps/web/src/invite-dialog.js";
import { renderProjectSidebar } from "../../apps/web/src/project-sidebar.js";
import {
  SearchPaletteController,
  sortSearchItems,
} from "../../apps/web/src/search-dialog.js";

function installHappyDom(): Window {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
  vi.stubGlobal("HTMLButtonElement", win.HTMLButtonElement);
  vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
  return win;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Stage 4.5 PR 30: Concept A Quiet Precision Shell & Tokens", () => {
  it("ships Light & Dark Concept A CSS tokens and dialog overscroll containment", () => {
    const shellCss = readFileSync("apps/web/src/styles.css", "utf8");
    const viewsCss = readFileSync("apps/web/src/styles-views.css", "utf8");

    expect(shellCss).toContain("--prood-accent: #4f46e5;");
    expect(shellCss).toContain("--prood-accent: #818cf8;");
    expect(shellCss).toContain("--prood-sidebar-bg: #f7f8fa;");
    expect(shellCss).toContain("--prood-sidebar-bg: #14171d;");
    expect(shellCss).toMatch(/\.prood-header\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(viewsCss).toContain("overscroll-behavior: contain");
    expect(viewsCss).toContain(".prood-view-tab.is-active");
    expect(viewsCss).toContain("dialog.prood-invite-dialog");
  });

  it("prioritizes exact ID and exact issue-key search matches while keeping tier order", () => {
    const makeItem = (
      id: string,
      matchField: WorkspaceSearchItemDto["matchField"],
    ): WorkspaceSearchItemDto => ({
      entityType: "task",
      id: `tsk_${id}` as TaskPublicId,
      projectId: "prj_1" as ProjectId,
      title: `Task ${id}`,
      snippet: "",
      matchField,
      issueKey: "PRD-1",
      updatedAt: "2026-12-07T00:00:00.000Z",
    });

    const sorted = sortSearchItems([
      makeItem("body", "body_match"),
      makeItem("partial", "title_match"),
      makeItem("key2", "exact_key"),
      makeItem("prefix", "title_prefix"),
      makeItem("exact_title", "title_exact"),
      makeItem("id1", "exact_id"),
      makeItem("key1", "exact_key"),
    ]);

    expect(sorted.map((item) => item.id)).toEqual([
      "tsk_id1",
      "tsk_key2",
      "tsk_key1",
      "tsk_exact_title",
      "tsk_prefix",
      "tsk_partial",
      "tsk_body",
    ]);
  });

  it("discards in-flight search responses when workspaceId or activeProjectId changes (UI-01 / AC-34)", async () => {
    installHappyDom();
    const i18n = createI18n();
    const wksA = "wks_01" as WorkspaceId;
    const wksB = "wks_02" as WorkspaceId;
    const prjA = "prj_01" as ProjectId;

    let currentWorkspace: WorkspaceId | null = wksA;
    let currentProject: ProjectId | null = prjA;

    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    const palette = new SearchPaletteController({
      getContext: () => ({
        workspaceId: currentWorkspace,
        activeProjectId: currentProject,
        projects: [],
        i18n,
      }),
      onSelectItem: () => {},
    });
    document.body.appendChild(palette.element);

    const input = palette.element.querySelector<HTMLInputElement>(
      "[data-search-input]",
    )!;
    input.value = "PRD-1";

    const pendingSearch = palette.executeSearch();
    // Workspace changes before fetch resolves (simulate stale async arrival)
    currentWorkspace = wksB;

    resolveFetch(
      new Response(
        JSON.stringify({
          contractVersion: "1.0.0",
          items: [
            {
              entityType: "task",
              id: "tsk_stale",
              projectId: prjA,
              title: "Stale Workspace Alpha Task",
              snippet: "",
              matchField: "exact_key",
              issueKey: "PRD-1",
              updatedAt: "2026-12-07T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await pendingSearch;

    expect(
      palette.element.querySelectorAll("[data-search-result-id]").length,
    ).toBe(0);
    expect(palette.element.textContent).not.toContain(
      "Stale Workspace Alpha Task",
    );
    palette.destroy();
  });

  it("renders workbench navigation, utility views, account info, and admin-only invite trigger in sidebar", () => {
    installHappyDom();
    const i18n = createI18n();
    const onSelectView = vi.fn();
    const onOpenInvite = vi.fn();
    const onSignOut = vi.fn();

    const adminAside = renderProjectSidebar({
      i18n,
      role: "admin",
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
      workspaceDevEnabled: true,
      activeView: "inbox",
      userDisplayName: "Alice Admin",
      userEmail: "alice@example.com",
      onSelectView,
      onOpenInvite,
      onSignOut,
      onToggleNewProject: () => {},
      onSelectProject: () => {},
      onNewProjectSubmit: () => {},
      onCancelNewProject: () => {},
      onNameChange: () => {},
      onVisibilityChange: () => {},
      onDevToggle: () => {},
      onPrefixChange: () => {},
    });

    for (const view of ["home", "my-tasks", "inbox", "trash", "audit", "settings"]) {
      expect(
        adminAside.querySelector(`[data-nav-view="${view}"]`),
      ).not.toBeNull();
    }
    expect(
      adminAside
        .querySelector('[data-nav-view="inbox"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
    expect(adminAside.textContent).toContain("Alice Admin");
    expect(adminAside.textContent).toContain("alice@example.com");

    const inviteBtn = adminAside.querySelector<HTMLButtonElement>(
      "[data-open-invite-modal]",
    );
    expect(inviteBtn).not.toBeNull();
    inviteBtn!.click();
    expect(onOpenInvite).toHaveBeenCalledTimes(1);

    adminAside
      .querySelector<HTMLButtonElement>('[data-nav-view="trash"]')!
      .click();
    expect(onSelectView).toHaveBeenCalledWith("trash");

    adminAside
      .querySelector<HTMLButtonElement>("[data-sidebar-signout]")!
      .click();
    expect(onSignOut).toHaveBeenCalledTimes(1);

    const memberAside = renderProjectSidebar({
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
      workspaceDevEnabled: true,
      activeView: "list",
      onSelectView,
      onOpenInvite,
      onToggleNewProject: () => {},
      onSelectProject: () => {},
      onNewProjectSubmit: () => {},
      onCancelNewProject: () => {},
      onNameChange: () => {},
      onVisibilityChange: () => {},
      onDevToggle: () => {},
      onPrefixChange: () => {},
    });
    expect(memberAside.querySelector("[data-open-invite-modal]")).toBeNull();
  });

  it("creates workspace invitations in InviteModalController and resets cleanly on authority/workspace change (UI-01)", async () => {
    const win = installHappyDom();
    const i18n = createI18n();
    const workspaceId = "wks_01" as WorkspaceId;
    let role: WorkspaceRole | null = "admin";

    const fakeInvitation: WorkspaceInvitationDto = {
      id: "inv_01" as InvitationId,
      workspaceId,
      email: "bob@example.com",
      role: "member",
      invitedBy: "usr_01" as UserId,
      createdAt: "2026-12-07T00:00:00.000Z",
      expiresAt: "2026-12-14T00:00:00.000Z",
      acceptedAt: null,
      acceptedByUserId: null,
      revokedAt: null,
    };

    let resolveSecondSubmit!: (res: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            contractVersion: "1.0.0",
            invitation: fakeInvitation,
            token: "tok_secret_once",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSecondSubmit = resolve;
          }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const onInvitationCreated = vi.fn();
    const modal = new InviteModalController({
      getContext: () => ({ workspaceId, role, i18n }),
      onInvitationCreated,
    });
    document.body.appendChild(modal.element);
    modal.open();

    const emailInput = modal.element.querySelector<HTMLInputElement>(
      "[data-invite-email]",
    )!;
    emailInput.value = "bob@example.com";
    emailInput.dispatchEvent(new win.Event("input") as unknown as Event);
    const pendingFirst = modal.submit();
    // Dismissing dialog mid-flight in the same workspace preserves the result on reopen
    modal.close();
    await pendingFirst;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onInvitationCreated).toHaveBeenCalledTimes(1);
    modal.open();
    const result = modal.element.querySelector<HTMLElement>(
      "[data-invite-result]",
    )!;
    expect(result.hidden).toBe(false);
    expect(result.textContent).toContain("tok_secret_once");
    expect(result.textContent).toContain("/invite?token=tok_secret_once");

    // In-flight submit cancelled via reset() does not fire onInvitationCreated
    emailInput.value = "carol@example.com";
    emailInput.dispatchEvent(new win.Event("input") as unknown as Event);
    const pendingSecond = modal.submit();
    modal.reset();
    resolveSecondSubmit(
      new Response(
        JSON.stringify({
          contractVersion: "1.0.0",
          invitation: fakeInvitation,
          token: "tok_cancelled",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    await pendingSecond;
    expect(onInvitationCreated).toHaveBeenCalledTimes(1);

    // Demote role + simulate reset (UI-01): modal clears token & disables further opens
    role = "viewer";
    expect(result.hidden).toBe(true);
    expect(result.textContent).toBe("");
    modal.open();
    expect(modal.element.hasAttribute("open")).toBe(false);
    modal.destroy();
  });

  it("ships English + Japanese dictionaries with English fallback for missing keys", () => {
    const newKeys = [
      "sidebar.workspaceNav",
      "sidebar.utilities",
      "sidebar.inviteMember",
      "inviteModal.title",
      "inviteModal.emailLabel",
      "inviteModal.emailPlaceholder",
      "inviteModal.roleLabel",
      "inviteModal.submit",
      "inviteModal.submitting",
      "inviteModal.createdNotice",
      "inviteModal.copyToken",
      "inviteModal.copyLink",
    ] as const;

    for (const key of newKeys) {
      expect(enMessages[key]).toBeTruthy();
      expect(jaMessages[key]).toBeTruthy();
    }

    const partialJa = createI18n({
      locale: "ja",
      catalogs: { ja: { "sidebar.workspaceNav": "ワークスペース" } },
    });
    expect(partialJa.t("sidebar.workspaceNav")).toBe("ワークスペース");
    expect(partialJa.t("inviteModal.title")).toBe(
      enMessages["inviteModal.title"],
    );
  });
});
