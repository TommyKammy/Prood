// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractMentionIdentifiers,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createAutomationStudioView } from "../../packages/features/automation/browser/studio-view.js";
import { createWorkbenchView } from "../../packages/features/workbench/browser/index.js";
import { createShellRealtimeController } from "../../apps/web/src/realtime.js";
import { TaskPaneFollowersSection } from "../../apps/web/src/task-pane/followers-section.js";
import { createProodWorker } from "../../apps/worker/src/worker.js";
import { ProjectDataController } from "../../apps/web/src/workspace/project-data-controller.js";

class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
  closed = false;

  constructor(public readonly url: string) {
    MockEventSource.instances.push(this);
  }
  addEventListener(type: string, cb: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, cb: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      arr.filter((fn) => fn !== cb),
    );
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown) {
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }
}

describe("Hardening PR-2: Unit regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    MockEventSource.instances = [];
    document.body.replaceChildren();
  });

  it("inbox.* and ai.settings.updated SSE events do not trigger full workspace reloads or admin-refresh", () => {
    vi.stubGlobal("EventSource", MockEventSource);
    const wsId = "wks_00000000000000000000000001" as WorkspaceId;
    const reloadWorkspace = vi.fn();
    const refreshAiAvailability = vi.fn();
    const onWorkbench = vi.fn();
    const onAdmin = vi.fn();
    window.addEventListener("prood:workbench-refresh", onWorkbench);
    document.addEventListener("prood:admin-refresh", onAdmin);

    const ctrl = createShellRealtimeController({
      getActiveWorkspaceId: () => wsId,
      getActiveProjectId: () => null,
      getTasks: () => [],
      setTasks: () => {},
      pushPendingEvent: () => {},
      reloadWorkspace,
      reloadProject: () => {},
      refreshSession: () => {},
      refreshAiAvailability,
      formatTaskNotice: (title) => title,
    });
    ctrl.connect(wsId);

    const es = MockEventSource.instances[0]!;
    es.emit("change", {
      contractVersion: 1,
      type: "change",
      eventId: "evt_1",
      eventType: "inbox.created",
      workspaceId: wsId,
      projectId: null,
      occurredAt: "2026-12-23T00:00:00.000Z",
      cursor: "1",
    });
    es.emit("change", {
      contractVersion: 1,
      type: "change",
      eventId: "evt_2",
      eventType: "inbox.updated",
      workspaceId: wsId,
      projectId: null,
      occurredAt: "2026-12-23T00:00:01.000Z",
      cursor: "2",
    });
    expect(onWorkbench).toHaveBeenCalledTimes(2);
    expect(reloadWorkspace).not.toHaveBeenCalled();
    expect(onAdmin).not.toHaveBeenCalled();

    es.emit("change", {
      contractVersion: 1,
      type: "change",
      eventId: "evt_3",
      eventType: "ai.settings.updated",
      workspaceId: wsId,
      projectId: null,
      occurredAt: "2026-12-23T00:00:02.000Z",
      cursor: "3",
    });
    expect(refreshAiAvailability).toHaveBeenCalledWith(wsId);
    expect(reloadWorkspace).not.toHaveBeenCalled();
    expect(onAdmin).not.toHaveBeenCalled();

    ctrl.close();
    window.removeEventListener("prood:workbench-refresh", onWorkbench);
    document.removeEventListener("prood:admin-refresh", onAdmin);
  });

  it("setAiRuleDraftEnabled toggles AI draft box in-place without losing unsaved automation rule draft", async () => {
    const projectId = "prj_00000000000000000000000001";
    const workspaceId = "wks_00000000000000000000000001";
    const statusId = "sts_00000000000000000000000001";

    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          projectId,
          manage: true,
          statuses: [{ id: statusId, name: "Done", category: "done", position: 0 }],
          members: [{ id: "usr_1", displayName: "Admin", email: "a@example.com" }],
          customFields: [],
          rules: [],
          tasks: [],
          draflowCapabilities: {
            canUseHttp: false,
            canUseCompound: true,
            supportedTriggers: ["task.created"],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const view = createAutomationStudioView({
      projectId,
      workspaceId,
      aiRuleDraftEnabled: true,
      currentUserId: "usr_1",
      t: (k: string) => k,
    });
    document.body.append(view.element);

    await vi.waitFor(() => {
      expect(view.element.querySelector("[data-auto-ai-draft-box]")).not.toBeNull();
    });

    const nameInput = view.element.querySelector<HTMLInputElement>(
      '[data-testid="automation-rule-name"]',
    )!;
    nameInput.value = "unsaved-rule-draft";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Toggle AI off in-place: AI box disappears, unsaved rule name survives.
    view.setAiRuleDraftEnabled(false);
    expect(view.element.querySelector("[data-auto-ai-draft-box]")).toBeNull();
    expect(
      view.element.querySelector<HTMLInputElement>('[data-testid="automation-rule-name"]')
        ?.value,
    ).toBe("unsaved-rule-draft");

    // Toggle AI back on: AI box reappears, unsaved rule name still survives.
    view.setAiRuleDraftEnabled(true);
    expect(view.element.querySelector("[data-auto-ai-draft-box]")).not.toBeNull();
    expect(
      view.element.querySelector<HTMLInputElement>('[data-testid="automation-rule-name"]')
        ?.value,
    ).toBe("unsaved-rule-draft");

    view.destroy();
  });

  it("L4: extractMentionIdentifiers ignores @mentions in code fences and inline code in linear time", () => {
    const md = [
      "Ping @alice@example.com outside code.",
      "Inline `@bob@example.com` is code.",
      "```ts",
      "// @carol@example.com in backtick fence",
      "```",
      "~~~",
      "@dave@example.com in tilde fence",
      "~~~",
      "> ```",
      "> @eve@example.com in quoted fence",
      "> ```",
      "And @frank_dev works.",
    ].join("\n");

    expect(extractMentionIdentifiers(md)).toEqual([
      "alice@example.com",
      "frank_dev",
    ]);

    const hostile = `@a ${"`".repeat(50_000)}`;
    const t0 = performance.now();
    expect(extractMentionIdentifiers(hostile)).toEqual(["a"]);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("followers section recovers from failed add/remove when initial load had not completed", async () => {
    const taskId = "tsk_00000000000000000000000001" as TaskPublicId;
    const projectId = "prj_00000000000000000000000001" as ProjectId;
    const wsId = "wks_00000000000000000000000001" as WorkspaceId;
    const userId = "usr_00000000000000000000000001" as UserId;

    let getCalls = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/followers") && (!init?.method || init.method === "GET")) {
        getCalls += 1;
        return new Response(
          JSON.stringify({ followers: [], isFollowing: false }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/followers") && init?.method === "DELETE") {
        return new Response(
          JSON.stringify({ error: { code: "INTERNAL", messageKey: "error.generic" } }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const hostEl = document.createElement("div");
    const strip = document.createElement("div");
    strip.setAttribute("data-task-pane-followers", "true");
    hostEl.append(strip);

    const section = new TaskPaneFollowersSection({
      element: hostEl,
      opts: {
        taskId,
        workspaceId: wsId,
        currentUserId: userId,
      } as never,
      t: (k) => k,
      getProject: () => ({ id: projectId, workspaceId: wsId }) as never,
      getState: () => ({ task: { id: taskId } }) as never,
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isSaving: () => false,
      setError: vi.fn(),
      setNotice: vi.fn(),
      renderBanners: vi.fn(),
      refreshTimeline: () => {},
      syncFromServer: async () => {},
      applyCustomFieldsSaved: () => {},
      onSectionMetaChanged: () => {},
    });

    // Simulate failed removeMember before initial load has completed (`loaded === false`).
    await (section as unknown as { removeMember: (id: UserId) => Promise<void> }).removeMember(
      userId,
    );
    await vi.waitFor(() => {
      expect(getCalls).toBeGreaterThanOrEqual(1);
    });
  });

  it("workbench sends category on markAllInboxRead and diff-only inAppKinds on preference PATCH", async () => {
    const wsId = "wks_00000000000000000000000001" as WorkspaceId;
    const calls: Array<{ url: string; method: string; body: unknown }> = [];

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.includes("/inbox/read-all")) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            workspaceId: wsId,
            updatedCount: 1,
            unreadCount: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/inbox") && method === "GET") {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            workspaceId: wsId,
            items: [
              {
                id: "ibx_00000000000000000000000001",
                workspaceId: wsId,
                projectId: null,
                taskId: "tsk_00000000000000000000000001",
                kind: "mention",
                category: "directed",
                title: "Ping",
                bodyPreview: "Hello",
                actorUserId: null,
                actorDisplayName: "Admin",
                readAt: null,
                archivedAt: null,
                createdAt: "2026-12-23T00:00:00.000Z",
              },
            ],
            unreadCount: 2,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/notifications/preferences")) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            preferences: {
              emailMode: "immediate",
              contentPolicy: "redacted",
              inAppKinds: {
                task_assigned: true,
                mention: true,
                comment: true,
                approval_requested: true,
                approval_decided: true,
                status_changed: false,
                due_changed: true,
                task_completed: true,
                due_soon: true,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const view = createWorkbenchView({
      mode: "inbox",
      workspaceId: wsId,
      inboxCategory: "directed",
      locale: "en",
      t: (k: string) => k,
      onOpenTask: () => {},
      onNavigateMode: () => {},
    } as never);
    document.body.append(view.element);

    await vi.waitFor(() => {
      expect(view.element.querySelector("[data-inbox-read-all]")).not.toBeNull();
    });

    // Click Mark All Read while filtered to "directed"
    view.element.querySelector<HTMLButtonElement>("[data-inbox-read-all]")!.click();
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url.includes("/inbox/read-all"))).toBe(true);
    });
    const readAllCall = calls.find((c) => c.url.includes("/inbox/read-all"))!;
    expect(readAllCall.body).toEqual({ category: "directed" });

    // Open prefs, flip only one key -> PATCH sends only changed key
    view.element.querySelector<HTMLButtonElement>("[data-inbox-prefs-toggle]")?.click();
    await vi.waitFor(() => {
      expect(calls.some((c) => c.url.includes("/notifications/preferences") && c.method === "GET")).toBe(true);
    });
    const cb = view.element.querySelector<HTMLInputElement>(
      '[data-inbox-prefs-kind="due_soon"]',
    );
    if (cb) {
      cb.checked = false;
      cb.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        expect(calls.some((c) => c.url.includes("/notifications/preferences") && c.method === "PATCH")).toBe(true);
      });
      const patchCall = calls.find(
        (c) => c.url.includes("/notifications/preferences") && c.method === "PATCH",
      )!;
      expect(patchCall.body).toEqual({ inAppKinds: { due_soon: false } });
    }

    view.destroy();
  });

  it("L7: disabling AI cancels in-flight rule draft generation so late response cannot overwrite user draft", async () => {
    const projectId = "prj_00000000000000000000000001";
    const workspaceId = "wks_00000000000000000000000001";
    const statusId = "sts_00000000000000000000000001";

    let resolveDraft!: (res: Response) => void;
    const draftPromise = new Promise<Response>((resolve) => {
      resolveDraft = resolve;
    });

    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ai/automation-rule-draft")) {
        return draftPromise;
      }
      return new Response(
        JSON.stringify({
          projectId,
          manage: true,
          statuses: [{ id: statusId, name: "Done", category: "done", position: 0 }],
          members: [{ id: "usr_1", displayName: "Admin", email: "a@example.com" }],
          customFields: [],
          rules: [],
          tasks: [],
          draflowCapabilities: {
            canUseHttp: false,
            canUseCompound: true,
            supportedTriggers: ["task.created"],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const view = createAutomationStudioView({
      projectId,
      workspaceId,
      aiRuleDraftEnabled: true,
      currentUserId: "usr_1",
      t: (k: string) => k,
    });
    document.body.append(view.element);

    await vi.waitFor(() => {
      expect(view.element.querySelector("[data-auto-ai-generate]")).not.toBeNull();
    });

    const nameInput = view.element.querySelector<HTMLInputElement>(
      '[data-testid="automation-rule-name"]',
    )!;
    nameInput.value = "keep-my-draft";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));

    const promptInput = view.element.querySelector<HTMLTextAreaElement>(
      "[data-auto-ai-prompt]",
    )!;
    promptInput.value = "Generate a rule";
    promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    view.element.querySelector<HTMLButtonElement>("[data-auto-ai-generate]")!.click();

    // Disable AI while draft request is still in flight.
    view.setAiRuleDraftEnabled(false);

    // Resolve late AI response after disable.
    resolveDraft(
      new Response(
        JSON.stringify({
          proposal: {
            id: "prp_1",
            title: "AI Overwrite",
            content: {
              name: "ai-overwrite",
              definition: {
                when: "task.created",
                action: { type: "add_comment", body: "hi" },
              },
            },
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(
      view.element.querySelector<HTMLInputElement>('[data-testid="automation-rule-name"]')
        ?.value,
    ).toBe("keep-my-draft");
    view.destroy();
  });

  it("M2: worker reports due-soon workspace errors to onError and lastError", async () => {
    const errors: Array<{ phase: string; message: string }> = [];
    const fakeUow = {
      async run<T>(fn: (repos: never) => Promise<T>): Promise<T> {
        return fn({
          taskFollowers: {
            listAllWorkspaceTimezones: async () => [
              { workspaceId: "wks_00000000000000000000000001", timezone: "UTC" },
            ],
            listDueSoonCandidateTasks: async () => {
              throw new Error("DB down during due_soon");
            },
          },
        } as never);
      },
    };
    const worker = createProodWorker({
      uow: fakeUow as never,
      onError: (err, phase) => {
        errors.push({
          phase,
          message: err instanceof Error ? err.message : String(err),
        });
      },
    });
    await worker.runDueSoonNotificationsOnce();
    expect(errors).toEqual([
      { phase: "due_soon", message: "DB down during due_soon" },
    ]);
    expect(worker.getHealth().lastError).toEqual({
      phase: "due_soon",
      message: "DB down during due_soon",
    });
  });

  it("Workbench inbox follows nextCursor/hasMore so older unread notifications remain reachable", async () => {
    const wsId = "wks_00000000000000000000000001";
    const fetchedUrls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("cursor=2026-12-23T00%3A00%3A00.000Z%7Cibx_page1")) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            workspaceId: wsId,
            unreadCount: 1,
            hasMore: false,
            nextCursor: null,
            items: [
              {
                id: "ibx_older_unread",
                workspaceId: wsId,
                projectId: "prj_1",
                recipientUserId: "usr_1",
                actorUserId: "usr_2",
                actorDisplayName: "Alice",
                kind: "mention",
                category: "directed",
                taskId: "tsk_older",
                commentId: null,
                approvalId: null,
                title: "Older unread task",
                bodyPreview: "Ping",
                readAt: null,
                archivedAt: null,
                createdAt: "2026-12-22T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          contractVersion: 1,
          workspaceId: wsId,
          unreadCount: 1,
          hasMore: true,
          nextCursor: "2026-12-23T00:00:00.000Z|ibx_page1",
          items: [
            {
              id: "ibx_page1",
              workspaceId: wsId,
              projectId: "prj_1",
              recipientUserId: "usr_1",
              actorUserId: "usr_2",
              actorDisplayName: "Alice",
              kind: "comment",
              category: "following",
              taskId: "tsk_1",
              commentId: null,
              approvalId: null,
              title: "Recent read task",
              bodyPreview: "Hi",
              readAt: "2026-12-23T00:01:00.000Z",
              archivedAt: null,
              createdAt: "2026-12-23T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const view = createWorkbenchView({
      mode: "inbox",
      workspaceId: wsId,
      inboxFilter: "unread",
      locale: "en",
      t: (k: string) => k,
      onOpenTask: () => {},
      onNavigateMode: () => {},
    } as never);
    document.body.append(view.element);

    await vi.waitFor(() => {
      expect(view.element.textContent).toContain("Older unread task");
    });
    expect(
      fetchedUrls.some(
        (u) =>
          u.includes("limit=200") &&
          u.includes("cursor=2026-12-23T00%3A00%3A00.000Z%7Cibx_page1"),
      ),
    ).toBe(true);
    view.destroy();
  });

  it("ProjectDataController guards refreshAiAvailability against out-of-order responses and transient errors", async () => {
    const wsId = "wks_00000000000000000000000001" as WorkspaceId;
    const syncAiAvailabilityTargets = vi.fn();
    const ctrl = new ProjectDataController({
      getActiveWorkspaceId: () => wsId,
      syncAiAvailabilityTargets,
    } as never);

    const pending: Array<(res: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve);
        }),
    );

    const p1 = ctrl.refreshAiAvailability(wsId);
    const p2 = ctrl.refreshAiAvailability(wsId);
    // Resolve newer request first (AI disabled), then older stale request (AI enabled).
    pending[1]!(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          availability: {
            workspaceId: wsId,
            enabled: false,
            configuredPurposes: [],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await p2;
    expect(ctrl.aiAvailability?.enabled).toBe(false);

    pending[0]!(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          availability: {
            workspaceId: wsId,
            enabled: true,
            configuredPurposes: ["note_draft"],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await p1;
    expect(ctrl.aiAvailability?.enabled).toBe(false);
    expect(syncAiAvailabilityTargets).toHaveBeenCalledTimes(1);

    // Transient 503 preserves current availability; 403 clears it.
    const p3 = ctrl.refreshAiAvailability(wsId);
    pending[2]!(new Response("{}", { status: 503 }));
    await p3;
    expect(ctrl.aiAvailability?.enabled).toBe(false);

    const p4 = ctrl.refreshAiAvailability(wsId);
    pending[3]!(new Response("{}", { status: 403 }));
    await p4;
    expect(ctrl.aiAvailability).toBeNull();
  });
});
