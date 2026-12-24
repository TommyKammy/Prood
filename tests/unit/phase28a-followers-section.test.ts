// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTRACT_VERSION, type ProjectDto, type TaskDto } from "@prood/contracts";
import type { ProjectId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { TaskPaneFollowersSection } from "../../apps/web/src/task-pane/followers-section.js";
import type { TaskPaneSectionHost } from "../../apps/web/src/task-pane/types.js";

const wsId = "wks_00000000000000000000000001" as WorkspaceId;
const projId = "prj_00000000000000000000000001" as ProjectId;
const taskId = "tsk_00000000000000000000000001" as TaskPublicId;
const userId = "usr_00000000000000000000000001" as UserId;

const project = {
  id: projId,
  workspaceId: wsId,
  name: "Followers Test",
  visibility: "workspace",
  statuses: [],
} as unknown as ProjectDto;

const task = {
  id: taskId,
  projectId: projId,
  title: "Sample task",
  version: 1,
} as unknown as TaskDto;

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("TaskPaneFollowersSection", () => {
  it("dismisses the picker on outside pointerdown without detaching pressed follower controls", async () => {
    const i18n = createI18n();
    const putCalls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/followers/me") && method === "PUT") {
          const parsed = init?.body ? JSON.parse(String(init.body)) : null;
          putCalls.push({ url, method, body: parsed });
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            isFollowing: true,
            followers: [
              {
                userId,
                displayName: "Alice",
                email: "alice@example.com",
                source: "manual",
                createdAt: "2026-12-22T00:00:00.000Z",
              },
            ],
          });
        }
        if (url.includes("/followers")) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            isFollowing: false,
            followers: [],
          });
        }
        if (url.includes("/members")) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            members: [
              {
                userId,
                displayName: "Alice",
                email: "alice@example.com",
                role: "editor",
              },
            ],
          });
        }
        return jsonResponse({});
      }),
    );

    const root = document.createElement("div");
    const container = document.createElement("div");
    container.setAttribute("data-task-pane-followers", "");
    root.append(container);
    document.body.append(root);

    const host: TaskPaneSectionHost = {
      element: root,
      opts: {
        taskId,
        project,
        projects: [project],
        i18n,
        canWrite: true,
        currentUserId: userId,
        workspaceId: wsId,
        onClose: vi.fn(),
        onTaskSaved: vi.fn(),
        onTaskDeleted: vi.fn(),
        onOpenTask: vi.fn(),
        onCopyCreated: vi.fn(),
        onSubtaskCreated: vi.fn(),
      },
      t: (key, params) => i18n.t(key as never, params),
      getProject: () => project,
      getState: () => ({
        task,
        baseVersion: 1,
        isDirty: false,
        remoteUpdate: false,
        deleted: false,
        conflictCurrentVersion: null,
      }),
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isMoving: () => false,
      setError: vi.fn(),
      setNotice: vi.fn(),
      renderBanners: vi.fn(),
      refreshTimeline: vi.fn(),
      syncFromServer: vi.fn(async () => {}),
    };

    const section = new TaskPaneFollowersSection(host);
    onTestFinished(() => section.destroy());
    await section.load();

    const addBtn = () =>
      root.querySelector<HTMLButtonElement>("[data-task-pane-follower-add]")!;
    const followBtn = () =>
      root.querySelector<HTMLButtonElement>("[data-task-pane-follow-toggle]")!;

    addBtn().click();
    await vi.waitFor(() =>
      expect(root.querySelector("[data-task-pane-follower-picker]")).toBeTruthy(),
    );
    const openAddBtn = addBtn();
    expect(openAddBtn.getAttribute("aria-expanded")).toBe("true");

    const pressedFollowBtn = followBtn();
    pressedFollowBtn.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true }),
    );
    expect(root.querySelector("[data-task-pane-follower-picker]")).toBeNull();
    expect(openAddBtn.getAttribute("aria-expanded")).toBe("false");
    expect(pressedFollowBtn.isConnected).toBe(true);

    // First click on the preserved button invokes PUT /followers/me.
    pressedFollowBtn.click();
    await vi.waitFor(() => expect(putCalls).toHaveLength(1));
    expect(putCalls[0]?.body).toEqual({ following: true });
    await vi.waitFor(() =>
      expect(followBtn().getAttribute("aria-pressed")).toBe("true"),
    );
  });

  it("keeps the follow toggle disabled and shows retry on initial load failure", async () => {
    const i18n = createI18n();
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/followers")) {
          attempt += 1;
          if (attempt === 1) {
            return jsonResponse({ error: { messageKey: "error.generic" } }, 503);
          }
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            isFollowing: true,
            followers: [
              {
                userId,
                displayName: "Alice",
                email: "alice@example.com",
                source: "manual",
                createdAt: "2026-12-22T00:00:00.000Z",
              },
            ],
          });
        }
        return jsonResponse({});
      }),
    );

    const root = document.createElement("div");
    const container = document.createElement("div");
    container.setAttribute("data-task-pane-followers", "");
    root.append(container);
    document.body.append(root);

    const host: TaskPaneSectionHost = {
      element: root,
      opts: {
        taskId,
        project,
        projects: [project],
        i18n,
        canWrite: true,
        currentUserId: userId,
        workspaceId: wsId,
        onClose: vi.fn(),
        onTaskSaved: vi.fn(),
        onTaskDeleted: vi.fn(),
        onOpenTask: vi.fn(),
        onCopyCreated: vi.fn(),
        onSubtaskCreated: vi.fn(),
      },
      t: (key, params) => i18n.t(key as never, params),
      getProject: () => project,
      getState: () => ({
        task,
        baseVersion: 1,
        isDirty: false,
        remoteUpdate: false,
        deleted: false,
        conflictCurrentVersion: null,
      }),
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isMoving: () => false,
      setError: vi.fn(),
      setNotice: vi.fn(),
      renderBanners: vi.fn(),
      refreshTimeline: vi.fn(),
      syncFromServer: vi.fn(async () => {}),
    };

    const section = new TaskPaneFollowersSection(host);
    onTestFinished(() => section.destroy());
    await section.load();

    const followBtn = () =>
      root.querySelector<HTMLButtonElement>("[data-task-pane-follow-toggle]")!;
    const retryBtn = () =>
      root.querySelector<HTMLButtonElement>("[data-task-pane-followers-retry]")!;

    expect(followBtn().disabled).toBe(true);
    expect(root.querySelector("[data-task-pane-followers-error]")).toBeTruthy();
    expect(retryBtn()).toBeTruthy();
    expect(root.textContent).not.toContain(i18n.t("taskPane.followersEmpty"));

    retryBtn().click();
    await vi.waitFor(() => {
      expect(root.querySelector("[data-task-pane-followers-error]")).toBeNull();
      expect(root.querySelector("[data-task-pane-follower-chip]")).toBeTruthy();
    });
    expect(followBtn().disabled).toBe(false);
    expect(followBtn().getAttribute("aria-pressed")).toBe("true");
  });

  it("ignores overlapping loads started during a pending mutation", async () => {
    const i18n = createI18n();
    let resolveMutation!: (res: Response) => void;
    let resolveOverlappingLoad!: (res: Response) => void;
    let getCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/followers/me") && method === "PUT") {
          return new Promise<Response>((resolve) => {
            resolveMutation = resolve;
          });
        }
        if (url.includes("/followers")) {
          getCount += 1;
          if (getCount === 1) {
            return jsonResponse({
              contractVersion: CONTRACT_VERSION,
              isFollowing: true,
              followers: [
                {
                  userId,
                  displayName: "Alice",
                  email: "alice@example.com",
                  source: "manual",
                  createdAt: "2026-12-22T00:00:00.000Z",
                },
              ],
            });
          }
          return new Promise<Response>((resolve) => {
            resolveOverlappingLoad = resolve;
          });
        }
        return jsonResponse({});
      }),
    );

    const root = document.createElement("div");
    const container = document.createElement("div");
    container.setAttribute("data-task-pane-followers", "");
    root.append(container);
    document.body.append(root);

    const host: TaskPaneSectionHost = {
      element: root,
      opts: {
        taskId,
        project,
        projects: [project],
        i18n,
        canWrite: true,
        currentUserId: userId,
        workspaceId: wsId,
        onClose: vi.fn(),
        onTaskSaved: vi.fn(),
        onTaskDeleted: vi.fn(),
        onOpenTask: vi.fn(),
        onCopyCreated: vi.fn(),
        onSubtaskCreated: vi.fn(),
      },
      t: (key, params) => i18n.t(key as never, params),
      getProject: () => project,
      getState: () => ({
        task,
        baseVersion: 1,
        isDirty: false,
        remoteUpdate: false,
        deleted: false,
        conflictCurrentVersion: null,
      }),
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isMoving: () => false,
      setError: vi.fn(),
      setNotice: vi.fn(),
      renderBanners: vi.fn(),
      refreshTimeline: vi.fn(),
      syncFromServer: vi.fn(async () => {}),
    };

    const section = new TaskPaneFollowersSection(host);
    onTestFinished(() => section.destroy());
    await section.load();

    const followBtn = () =>
      root.querySelector<HTMLButtonElement>("[data-task-pane-follow-toggle]")!;
    expect(followBtn().getAttribute("aria-pressed")).toBe("true");

    // Start unfollow mutation (captures mutationSeq).
    followBtn().click();
    await vi.waitFor(() => expect(resolveMutation).toBeTypeOf("function"));

    // Start an overlapping realtime-style load while mutation is still pending.
    const overlappingLoad = section.load();
    await vi.waitFor(() =>
      expect(resolveOverlappingLoad).toBeTypeOf("function"),
    );

    // Mutation completes first with authoritative unfollowed state.
    resolveMutation(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        isFollowing: false,
        followers: [],
      }),
    );
    await vi.waitFor(() =>
      expect(followBtn().getAttribute("aria-pressed")).toBe("false"),
    );

    // Overlapping pre-mutation GET resolves later and must NOT overwrite state.
    resolveOverlappingLoad(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        isFollowing: true,
        followers: [
          {
            userId,
            displayName: "Alice",
            email: "alice@example.com",
            source: "manual",
            createdAt: "2026-12-22T00:00:00.000Z",
          },
        ],
      }),
    );
    await overlappingLoad;

    expect(followBtn().getAttribute("aria-pressed")).toBe("false");
    expect(root.querySelectorAll("[data-task-pane-follower-chip]")).toHaveLength(0);
  });

  it("restores keyboard focus to the follow toggle after a mutation completes", async () => {
    const i18n = createI18n();
    let resolveMutation!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/followers/me") && method === "PUT") {
          return new Promise<Response>((resolve) => {
            resolveMutation = resolve;
          });
        }
        if (url.includes("/followers")) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            isFollowing: false,
            followers: [],
          });
        }
        return jsonResponse({});
      }),
    );

    const root = document.createElement("div");
    const container = document.createElement("div");
    container.setAttribute("data-task-pane-followers", "");
    root.append(container);
    document.body.append(root);

    const host: TaskPaneSectionHost = {
      element: root,
      opts: {
        taskId,
        project,
        projects: [project],
        i18n,
        canWrite: true,
        currentUserId: userId,
        workspaceId: wsId,
        onClose: vi.fn(),
        onTaskSaved: vi.fn(),
        onTaskDeleted: vi.fn(),
        onOpenTask: vi.fn(),
        onCopyCreated: vi.fn(),
        onSubtaskCreated: vi.fn(),
      },
      t: (key, params) => i18n.t(key as never, params),
      getProject: () => project,
      getState: () => ({
        task,
        baseVersion: 1,
        isDirty: false,
        remoteUpdate: false,
        deleted: false,
        conflictCurrentVersion: null,
      }),
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isMoving: () => false,
      setError: vi.fn(),
      setNotice: vi.fn(),
      renderBanners: vi.fn(),
      refreshTimeline: vi.fn(),
      syncFromServer: vi.fn(async () => {}),
    };

    const section = new TaskPaneFollowersSection(host);
    onTestFinished(() => section.destroy());
    await section.load();

    const followBtn = () =>
      root.querySelector<HTMLButtonElement>("[data-task-pane-follow-toggle]")!;
    followBtn().focus();
    followBtn().click();
    await vi.waitFor(() => expect(resolveMutation).toBeTypeOf("function"));
    expect(followBtn().disabled).toBe(true);

    resolveMutation(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        isFollowing: true,
        followers: [
          {
            userId,
            displayName: "Alice",
            email: "alice@example.com",
            source: "manual",
            createdAt: "2026-12-22T00:00:00.000Z",
          },
        ],
      }),
    );
    await vi.waitFor(() => {
      expect(followBtn().disabled).toBe(false);
      expect(followBtn().getAttribute("aria-pressed")).toBe("true");
    });
    expect(document.activeElement).toBe(followBtn());
  });
});
