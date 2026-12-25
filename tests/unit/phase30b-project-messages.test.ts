// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectDto,
  ProjectMessageDto,
  ProjectMessageReplyDto,
} from "@prood/contracts";
import {
  INBOX_ITEM_KINDS,
  PROJECT_TAB_KEYS,
  validateProjectMessageBody,
  validateProjectMessageReplyBody,
  validateProjectMessageTitle,
  type ProjectId,
  type ProjectMessageId,
  type ProjectMessageReplyId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { renderProjectMessagesView } from "../../apps/web/src/project-messages-view.js";

const WS = "wks_01h0000000000000000000000" as WorkspaceId;
const PRJ = "prj_01h0000000000000000000000" as ProjectId;
const USR_1 = "usr_01h0000000000000000000001" as UserId;
const MSG_1 = "msg_01h0000000000000000000001" as ProjectMessageId;
const MSG_2 = "msg_01h0000000000000000000002" as ProjectMessageId;
const RPY_1 = "mry_01h0000000000000000000001" as ProjectMessageReplyId;
const TSK_1 = "tsk_01h0000000000000000000001" as TaskPublicId;

function makeProject(
  myRole: "admin" | "member" | "viewer" = "admin",
  archivedAt: string | null = null,
): ProjectDto {
  return {
    id: PRJ,
    workspaceId: WS,
    name: "Launch",
    slug: "launch",
    description: "",
    color: "blue",
    visibility: "workspace",
    kind: "general",
    leadUserId: USR_1,
    myRole,
    healthStatus: "on_track",
    startOn: null,
    targetOn: null,
    version: 1,
    archivedAt,
    deletedAt: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  } as unknown as ProjectDto;
}

function makeMessage(overrides: Partial<ProjectMessageDto> = {}): ProjectMessageDto {
  return {
    id: MSG_1,
    projectId: PRJ,
    workspaceId: WS,
    author: { id: USR_1, displayName: "Alice" },
    title: "Release kickoff",
    body: "Please review **checklist** and @bob",
    pinnedAt: null,
    pinnedBy: null,
    convertedTask: null,
    replyCount: 1,
    lastReplyAt: "2026-12-21T01:00:00.000Z",
    reactions: [],
    version: 1,
    canEdit: true,
    canDelete: true,
    canPin: true,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

function makeReply(overrides: Partial<ProjectMessageReplyDto> = {}): ProjectMessageReplyDto {
  return {
    id: RPY_1,
    messageId: MSG_1,
    projectId: PRJ,
    workspaceId: WS,
    author: { id: USR_1, displayName: "Alice" },
    body: "First reply",
    convertedTask: null,
    reactions: [],
    version: 1,
    canEdit: true,
    canDelete: true,
    createdAt: "2026-12-21T01:00:00.000Z",
    updatedAt: "2026-12-21T01:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Phase 30 PR-B: domain validators & project-messages-view", () => {
  it("exposes messages tab key, project_message inbox kind, and strict validators", () => {
    expect(PROJECT_TAB_KEYS).toContain("messages");
    expect(PROJECT_TAB_KEYS.slice(0, 4)).toEqual(["list", "board", "timeline", "overview"]);
    expect(INBOX_ITEM_KINDS).toContain("project_message");

    expect(validateProjectMessageTitle("")).toEqual({ ok: false, reason: "required" });
    expect(validateProjectMessageTitle("  Hello  ")).toEqual({ ok: true, title: "Hello" });
    expect(validateProjectMessageTitle("a".repeat(201))).toEqual({ ok: false, reason: "too_long" });

    expect(validateProjectMessageBody("   ")).toEqual({ ok: false, reason: "required" });
    expect(validateProjectMessageBody("line1\r\nline2")).toEqual({ ok: true, body: "line1\nline2" });
    expect(validateProjectMessageBody("x".repeat(20_001))).toEqual({ ok: false, reason: "too_long" });

    expect(validateProjectMessageReplyBody("")).toEqual({ ok: false, reason: "required" });
    expect(validateProjectMessageReplyBody("x".repeat(10_001))).toEqual({ ok: false, reason: "too_long" });
    expect(validateProjectMessageReplyBody("ok")).toEqual({ ok: true, body: "ok" });
  });

  it("renders list, creates message, replies, toggles reaction, pins, and converts to task", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage();
    const msg2 = makeMessage({ id: MSG_2, title: "Second topic", body: "Details", replyCount: 0 });
    const rpy1 = makeReply();
    const openedTasks: TaskPublicId[] = [];
    let taskCreatedCount = 0;
    let resolveReaction!: (r: Response) => void;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [rpy1] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg2 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_2}/pin`)) {
        return new Response(
          JSON.stringify({ contractVersion: 1, message: { ...msg2, pinnedAt: "2026-12-22T00:00:00.000Z", version: 2 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_2}/reactions`)) {
        return new Promise<Response>((resolve) => {
          resolveReaction = resolve;
        });
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_2}/convert-to-task`)) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            task: { id: TSK_1, title: "Second topic" },
            message: {
              ...msg2,
              pinnedAt: "2026-12-22T00:00:00.000Z",
              version: 3,
              convertedTask: { id: TSK_1, issueKey: "LCH-1", title: "Second topic", deleted: false },
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: (id) => openedTasks.push(id),
      onTaskCreated: () => {
        taskCreatedCount += 1;
      },
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_1}"]`)).not.toBeNull(),
    );

    // Create new message
    view.element.querySelector<HTMLButtonElement>("[data-messages-new]")!.click();
    const titleEl = view.element.querySelector<HTMLInputElement>("[data-messages-composer-title]")!;
    const bodyEl = view.element.querySelector<HTMLTextAreaElement>("[data-messages-composer-body]")!;
    titleEl.value = "Second topic";
    titleEl.dispatchEvent(new Event("input"));
    bodyEl.value = "Details";
    bodyEl.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>("[data-messages-composer]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_2}"]`)).not.toBeNull(),
    );

    // Pin message
    view.element.querySelector<HTMLButtonElement>(`[data-message-pin="${MSG_2}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-pin="${MSG_2}"]`)?.textContent).toBe("Unpin"),
    );

    // Reaction add disables trigger while in flight
    view.element.querySelector<HTMLButtonElement>(`[data-message-reactions="${MSG_2}"] [data-reaction-add]`)!.click();
    view.element.querySelector<HTMLButtonElement>(`[data-message-reactions="${MSG_2}"] [data-reaction-pick="thumbs_up"]`)!.click();
    await vi.waitFor(() =>
      expect(
        view.element.querySelector<HTMLButtonElement>(`[data-message-reactions="${MSG_2}"] [data-reaction-add]`)?.disabled,
      ).toBe(true),
    );
    resolveReaction(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          messageId: MSG_2,
          emoji: "thumbs_up",
          reacted: true,
          reactions: [{ emoji: "thumbs_up", count: 1, reactedByMe: true, sampleUsers: [{ id: USR_1, displayName: "Alice" }] }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() =>
      expect(
        view.element.querySelector(`[data-message-reactions="${MSG_2}"] [data-reaction-chip="thumbs_up"]`),
      ).not.toBeNull(),
    );

    // Convert to task and open linked task
    view.element.querySelector<HTMLButtonElement>(`[data-message-convert="${MSG_2}"]`)!.click();
    view.element.querySelector<HTMLFormElement>("[data-message-convert-form]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-open-task="${TSK_1}"]`)).not.toBeNull(),
    );
    expect(taskCreatedCount).toBe(1);
    view.element.querySelector<HTMLButtonElement>(`[data-message-open-task="${TSK_1}"]`)!.click();
    expect(openedTasks).toEqual([TSK_1]);

    view.destroy();
  });

  it("hides write controls for viewers and supports openMessage deep-link", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg2 = makeMessage({
      id: MSG_2,
      title: "Deep linked",
      canEdit: false,
      canDelete: false,
      canPin: false,
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith(`/messages/${MSG_2}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg2, replies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ contractVersion: 1, items: [msg2], nextCursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("viewer"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);
    view.openMessage(MSG_2);
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_2}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector<HTMLButtonElement>("[data-messages-new]")!.hidden).toBe(true);
    expect(view.element.querySelector("[data-message-reply-form]")).toBeNull();
    expect(view.element.querySelector(`[data-message-pin="${MSG_2}"]`)).toBeNull();
    expect(view.element.querySelector(`[data-message-edit="${MSG_2}"]`)).toBeNull();
    expect(view.element.querySelector(`[data-message-delete="${MSG_2}"]`)).toBeNull();
    expect(view.element.querySelector(`[data-message-convert="${MSG_2}"]`)).toBeNull();
    view.destroy();
  });

  it("T7: cancels stale detail on create, defers SSE refresh while typing/composing, isolates drafts, preserves reaction focus, handles 409 preserving draft, filters & dedupes", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "First", body: "Body 1", pinnedAt: "2026-12-21T02:00:00.000Z" });
    const msg2 = makeMessage({ id: MSG_2, title: "Second", body: "Body 2", replyCount: 0, pinnedAt: null });
    const PRJ_2 = "prj_01h0000000000000000000002" as ProjectId;
    const msg3Id = "msg_01h0000000000000000000003" as ProjectMessageId;
    const msg3 = makeMessage({ id: msg3Id, title: "Created", body: "Body 3", replyCount: 0, pinnedAt: "2026-12-21T03:00:00.000Z" });

    let resolveSlowDetail!: (r: Response) => void;
    let detailFetchCount = 0;
    let currentMsg1 = { ...msg1 };
    let rejectNextPatchWith409 = true;
    const seenPatchVersions: number[] = [];
    const urlChanges: Array<ProjectMessageId | null> = [];
    let listCallCount = 0;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        detailFetchCount += 1;
        if (detailFetchCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveSlowDetail = resolve;
          });
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, message: currentMsg1, replies: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_2}`)) {
        return new Response(
          JSON.stringify({ contractVersion: 1, message: msg2, replies: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.endsWith(`/messages/${msg3Id}`)) {
        return new Response(
          JSON.stringify({ contractVersion: 1, message: msg3, replies: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.includes("/messages")) {
        listCallCount += 1;
        if (url.includes("cursor=c1")) {
          // Intentionally overlap MSG_1 to test dedupe on Load more (M8)
          return new Response(
            JSON.stringify({ contractVersion: 1, items: [msg1, msg2], nextCursor: null }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("pinnedOnly=true")) {
          return new Response(
            JSON.stringify({ contractVersion: 1, items: [msg3, msg1], nextCursor: null }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            items: listCallCount === 1 ? [msg1] : [msg3, currentMsg1, msg2],
            nextCursor: listCallCount === 1 ? "c1" : null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith("/messages")) {
        return new Response(
          JSON.stringify({ contractVersion: 1, message: msg3 }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "PATCH" && url.endsWith(`/messages/${MSG_1}`)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { expectedVersion: number; title?: string; body?: string };
        seenPatchVersions.push(body.expectedVersion);
        if (rejectNextPatchWith409) {
          rejectNextPatchWith409 = false;
          currentMsg1 = { ...currentMsg1, title: "Server Updated", version: 2 };
          return new Response(
            JSON.stringify({ error: { code: "VERSION_CONFLICT", message: "conflict" } }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        currentMsg1 = { ...currentMsg1, title: body.title ?? currentMsg1.title, body: body.body ?? currentMsg1.body, version: 3 };
        return new Response(
          JSON.stringify({ contractVersion: 1, message: currentMsg1 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_1}/reactions`)) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            messageId: MSG_1,
            emoji: "thumbs_up",
            reacted: true,
            reactions: [{ emoji: "thumbs_up", count: 1, reactedByMe: true, sampleUsers: [{ id: USR_1, displayName: "Alice" }] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
      onMessageUrlChange: (id) => urlChanges.push(id),
    });
    document.body.append(view.element);

    // H5: initial list auto-selects MSG_1 (slow GET in flight). Creating MSG_3 must cancel stale GET.
    await vi.waitFor(() => expect(detailFetchCount).toBe(1));
    view.element.querySelector<HTMLButtonElement>("[data-messages-new]")!.click();
    const ct = view.element.querySelector<HTMLInputElement>("[data-messages-composer-title]")!;
    const cb = view.element.querySelector<HTMLTextAreaElement>("[data-messages-composer-body]")!;
    ct.value = "Created";
    ct.dispatchEvent(new Event("input"));
    cb.value = "Body 3";
    cb.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>("[data-messages-composer]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${msg3Id}"]`)).not.toBeNull(),
    );
    resolveSlowDetail(
      new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(view.element.querySelector(`[data-message-detail="${msg3Id}"]`)).not.toBeNull();

    // M8: Load more dedupes overlapping MSG_1
    const loadMoreBtn = view.element.querySelector<HTMLButtonElement>("[data-messages-load-more]");
    expect(loadMoreBtn).not.toBeNull();
    loadMoreBtn!.click();
    await vi.waitFor(() => {
      expect(view.element.querySelectorAll(`[data-message-row="${MSG_1}"]`)).toHaveLength(1);
      expect(view.element.querySelector(`[data-message-row="${MSG_2}"]`)).not.toBeNull();
    });

    // Select MSG_1 and wait for its detail fetch to settle before testing M3 reaction bar stability
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_1}"]`)!.click();
    await vi.waitFor(() => {
      expect(detailFetchCount).toBe(2);
      expect(view.element.querySelector(`[data-message-detail="${MSG_1}"]`)).not.toBeNull();
    });
    await new Promise((r) => setTimeout(r, 10));

    // M3: Reaction toggle keeps ReactionBarView mounted and restores focus to chip
    const rxBarNode = view.element.querySelector(`[data-message-reactions="${MSG_1}"]`)!;
    rxBarNode.querySelector<HTMLButtonElement>("[data-reaction-add]")!.click();
    rxBarNode.querySelector<HTMLButtonElement>('[data-reaction-pick="thumbs_up"]')!.click();
    await vi.waitFor(() =>
      expect(
        view.element.querySelector(`[data-message-reactions="${MSG_1}"] [data-reaction-chip="thumbs_up"]`),
      ).not.toBeNull(),
    );
    expect(view.element.querySelector(`[data-message-reactions="${MSG_1}"]`)).toBe(rxBarNode);
    expect(document.activeElement).toBe(
      rxBarNode.querySelector<HTMLButtonElement>('[data-reaction-chip="thumbs_up"]'),
    );

    // M1: Draft isolation between MSG_1 and MSG_2
    const replyTa1 = view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!;
    replyTa1.value = "Draft for 1";
    replyTa1.dispatchEvent(new Event("input"));

    // H4: Focus + IME composing defers SSE detail refresh until blur/compositionend
    const beforeCount = detailFetchCount;
    replyTa1.dispatchEvent(new Event("focus"));
    replyTa1.dispatchEvent(new Event("compositionstart"));
    window.dispatchEvent(
      new CustomEvent("prood:project-messages-refresh", {
        detail: { projectId: PRJ, messageId: MSG_1 },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(detailFetchCount).toBe(beforeCount);
    replyTa1.dispatchEvent(new Event("compositionend"));
    replyTa1.dispatchEvent(new Event("blur"));
    await vi.waitFor(() => expect(detailFetchCount).toBe(beforeCount + 1));

    // Switch to MSG_2 -> draft is empty; switch back to MSG_1 -> draft preserved
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_2}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_2}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!.value).toBe("");
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_1}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_1}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!.value).toBe(
      "Draft for 1",
    );

    // M4: 409 conflict reloads latest version while preserving edit draft; retry succeeds with v2
    view.element.querySelector<HTMLButtonElement>(`[data-message-edit="${MSG_1}"]`)!.click();
    const editTitle = view.element.querySelector<HTMLInputElement>("[data-message-edit-title]")!;
    editTitle.value = "My Edit Title";
    editTitle.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>(".prood-messages-edit-form")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector("[data-messages-error]")).not.toBeNull(),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector<HTMLInputElement>("[data-message-edit-title]")?.value).toBe(
        "My Edit Title",
      ),
    );
    // Retry save now sends refreshed version 2
    await new Promise((r) => setTimeout(r, 15));
    view.element.querySelector<HTMLFormElement>(".prood-messages-edit-form")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(".prood-message-detail-title")?.textContent).toBe("My Edit Title"),
    );
    expect(seenPatchVersions).toEqual([1, 2]);

    // M8: Active pinnedOnly filter does not insert unpinned deep-linked MSG_2
    view.element.querySelector<HTMLButtonElement>('[data-messages-filter="pinned"]')!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-row="${MSG_2}"]`)).toBeNull(),
    );
    view.openMessage(MSG_2);
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_2}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector(`[data-message-row="${MSG_2}"]`)).toBeNull();

    // L7: Project switch clears drafts & URL message param
    view.setContext({
      workspaceId: WS,
      project: { ...makeProject("admin"), id: PRJ_2 },
    });
    expect(urlChanges[urlChanges.length - 1]).toBeNull();

    view.destroy();
  });

  it.each([
    { status: 201, submitAgain: false },
    { status: 201, submitAgain: true },
    { status: 503, submitAgain: true },
  ])("ignores a stale POST after A → B → A (status $status, second POST $submitAgain)", async ({ status, submitAgain }) => {
    const posts: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/messages")) {
        return new Promise<Response>(resolve => posts.push(resolve));
      }
      return Promise.resolve(Response.json(String(input).includes("/members")
        ? { members: [] } : { contractVersion: 1, items: [], nextCursor: null }));
    });
    const project = makeProject();
    const onMessageUrlChange = vi.fn();
    const view = renderProjectMessagesView({
      i18n: createI18n({ locale: "en" }), workspaceId: WS, project, onOpenTask: () => {}, onMessageUrlChange,
    });
    document.body.append(view.element);
    const field = (key: string) => view.element.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `[data-messages-composer-${key}]`,
    )!;
    const compose = (text: string) => {
      view.element.querySelector<HTMLButtonElement>("[data-messages-new]")!.click();
      for (const key of ["title", "body"]) {
        const input = field(key);
        input.value = text + " " + key;
        input.dispatchEvent(new Event("input"));
      }
    };
    const submit = () => view.element.querySelector<HTMLFormElement>("[data-messages-composer]")!
      .dispatchEvent(new Event("submit", { cancelable: true }));

    compose("First");
    submit();
    view.setContext({ workspaceId: WS, project: { ...project, id: "prj_other" as ProjectId } });
    view.setContext({ workspaceId: WS, project });
    onMessageUrlChange.mockClear();
    compose("Second");
    if (submitAgain) submit();
    const body = field("body");
    if (!submitAgain) body.focus();
    posts[0]!(Response.json(status === 201
      ? { contractVersion: 1, message: makeMessage() }
      : { code: "INTERNAL", messageKey: "error.generic" }, { status }));
    // Let fetch, JSON parsing and the old submission's finally block settle.
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(view.element.querySelector("[data-messages-error], [data-messages-notice]")).toBeNull();
    expect(onMessageUrlChange).not.toHaveBeenCalled();
    expect(field("title").value).toBe("Second title");
    expect(field("body")).toBe(body);
    expect(body.value).toBe("Second body");
    expect(body.disabled).toBe(submitAgain);
    if (!submitAgain) {
      expect(document.activeElement).toBe(body);
      submit();
    }
    posts[1]!(Response.json({ contractVersion: 1, message: makeMessage({ id: MSG_2 }) }, { status: 201 }));
    await vi.waitFor(() => expect(view.getSelectedMessageId()).toBe(MSG_2));
    expect(view.element.querySelector("[data-messages-composer]")).toBeNull();
    view.destroy();
  });

  it.each([201, 503])("isolates pending replies across A → B → A (old response %i)", async status => {
    const posts: Array<(response: Response) => void> = [];
    const message = makeMessage({ replyCount: 0 });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/members")) return Response.json({ members: [] });
      if (init?.method === "POST" && url.endsWith("/replies")) {
        return new Promise<Response>(resolve => posts.push(resolve));
      }
      if (url.endsWith(`/messages/${MSG_1}`)) {
        return Response.json({ contractVersion: 1, message, replies: [] });
      }
      return Response.json({ contractVersion: 1, items: [message], nextCursor: null });
    });
    const project = makeProject();
    const view = renderProjectMessagesView({
      i18n: createI18n({ locale: "en" }), workspaceId: WS, project, onOpenTask: () => {},
    });
    document.body.append(view.element);
    const field = () => view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!;
    const write = (text: string) => {
      field().value = text;
      field().dispatchEvent(new Event("input"));
    };
    const submit = () => view.element.querySelector("[data-message-reply-form]")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(field()).not.toBeNull());
    write("First reply");
    submit();
    expect(field().disabled).toBe(true);
    view.setContext({ workspaceId: WS, project: { ...project, id: "prj_other" as ProjectId } });
    view.setContext({ workspaceId: WS, project });
    await vi.waitFor(() => expect(field()).not.toBeNull());
    expect(field().disabled).toBe(false);
    write("Second reply");
    const current = field();
    current.focus();
    current.setSelectionRange(2, 5);
    posts[0]!(Response.json(status === 201
      ? { contractVersion: 1, reply: makeReply() }
      : { code: "INTERNAL", messageKey: "error.generic" }, { status }));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(view.element.querySelector("[data-messages-error], [data-message-reply]")).toBeNull();
    expect(field()).toBe(current);
    expect(document.activeElement).toBe(current);
    expect([current.selectionStart, current.selectionEnd]).toEqual([2, 5]);
    expect(current.value).toBe("Second reply");
    submit();
    expect(posts).toHaveLength(2);
    posts[1]!(Response.json({ contractVersion: 1, reply: makeReply({ body: "Second reply" }) }, { status: 201 }));
    await vi.waitFor(() => expect(view.element.querySelector("[data-message-reply]")?.textContent).toContain("Second reply"));
    expect(field().value).toBe("");
    view.destroy();
  });

  it("refreshes the selected thread while a different thread's reply PATCH is pending", async () => {
    const first = makeMessage();
    const second = makeMessage({ id: MSG_2, title: "Second" });
    let finishPatch!: (response: Response) => void;
    let secondReads = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/members")) return Response.json({ members: [] });
      if (init?.method === "PATCH") return new Promise<Response>(resolve => { finishPatch = resolve; });
      if (url.endsWith(`/messages/${MSG_1}`)) {
        return Response.json({ contractVersion: 1, message: first, replies: [makeReply()] });
      }
      if (url.endsWith(`/messages/${MSG_2}`)) {
        const title = ++secondReads === 1 ? "Opened" : "Refreshed";
        return Response.json({ contractVersion: 1, message: { ...second, title }, replies: [] });
      }
      return Response.json({ contractVersion: 1, items: [first, second], nextCursor: null });
    });
    const view = renderProjectMessagesView({
      i18n: createI18n({ locale: "en" }), workspaceId: WS, project: makeProject(), onOpenTask: () => {},
    });
    document.body.append(view.element);
    const title = () => view.element.querySelector(".prood-message-detail-title")?.textContent;
    await vi.waitFor(() => expect(view.element.querySelector("[data-reply-edit]")).not.toBeNull());
    view.element.querySelector<HTMLButtonElement>("[data-reply-edit]")!.click();
    view.element.querySelector(".prood-messages-edit-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-reply-edit-body]")!.disabled).toBe(true);
    view.openMessage(MSG_2);
    await vi.waitFor(() => expect(title()).toBe("Opened"));
    window.dispatchEvent(new CustomEvent("prood:project-messages-refresh", {
      detail: { projectId: PRJ, messageId: MSG_2 },
    }));
    await vi.waitFor(() => expect(title()).toBe("Refreshed"));
    finishPatch(Response.json({ contractVersion: 1, reply: makeReply({ version: 2 }) }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(title()).toBe("Refreshed");
    expect(view.getSelectedMessageId()).toBe(MSG_2);
    view.destroy();
  });

  it("Codex P2 #4: disables composer and reply inputs while submission is pending", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "First", body: "Body 1", replyCount: 0 });
    const msg2 = makeMessage({ id: MSG_2, title: "Second", body: "Body 2", replyCount: 0 });
    let resolveCreate!: (r: Response) => void;
    let resolveReply!: (r: Response) => void;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_2}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg2, replies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1, msg2], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith("/messages")) {
        return new Promise<Response>((resolve) => {
          resolveCreate = resolve;
        });
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_1}/replies`)) {
        return new Promise<Response>((resolve) => {
          resolveReply = resolve;
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_1}"]`)).not.toBeNull(),
    );

    // Message composer inputs are disabled while POST /messages is pending
    view.element.querySelector<HTMLButtonElement>("[data-messages-new]")!.click();
    const titleEl = view.element.querySelector<HTMLInputElement>("[data-messages-composer-title]")!;
    const bodyEl = view.element.querySelector<HTMLTextAreaElement>("[data-messages-composer-body]")!;
    titleEl.value = "New";
    titleEl.dispatchEvent(new Event("input"));
    bodyEl.value = "Body";
    bodyEl.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>("[data-messages-composer]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    expect(view.element.querySelector<HTMLInputElement>("[data-messages-composer-title]")?.disabled).toBe(true);
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-messages-composer-body]")?.disabled).toBe(true);
    resolveCreate(
      new Response(JSON.stringify({ contractVersion: 1, message: msg1 }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector("[data-messages-composer]")).toBeNull(),
    );

    // Reply textarea is disabled while POST /replies is pending
    const replyEl = view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!;
    replyEl.value = "Reply text";
    replyEl.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>("[data-message-reply-form]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")?.disabled).toBe(true);
    // Switching to MSG_2 while MSG_1's reply is pending leaves MSG_2's composer enabled
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_2}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_2}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")?.disabled).toBe(false);
    // Switching back to MSG_1 before resolve still shows disabled until resolved
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_1}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_1}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")?.disabled).toBe(true);
    resolveReply(
      new Response(JSON.stringify({ contractVersion: 1, reply: makeReply() }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")?.disabled).toBe(false),
    );
    // Also verify draft cleanup occurs even when reply completes while another message is selected
    const replyEl2 = view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!;
    replyEl2.value = "Second reply while away";
    replyEl2.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>("[data-message-reply-form]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_2}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_2}"]`)).not.toBeNull(),
    );
    resolveReply(
      new Response(JSON.stringify({ contractVersion: 1, reply: makeReply() }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_1}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-detail="${MSG_1}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")?.value).toBe("");
    view.destroy();
  });

  it("Codex P2 #5: locks edit inputs during PATCH and keeps another reply editor open when earlier reply PATCH resolves", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "First", body: "Body 1", replyCount: 2 });
    const RPY_2 = "mry_01h0000000000000000000002" as ProjectMessageReplyId;
    const rpy1 = makeReply({ id: RPY_1, body: "Reply 1" });
    const rpy2 = makeReply({ id: RPY_2, body: "Reply 2", createdAt: "2026-12-21T01:05:00.000Z" });
    let resolveMsgPatch!: (r: Response) => void;
    let resolveRpy1Patch!: (r: Response) => void;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [rpy1, rpy2] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "PATCH" && url.endsWith(`/messages/${MSG_1}`)) {
        return new Promise<Response>((resolve) => {
          resolveMsgPatch = resolve;
        });
      }
      if (method === "PATCH" && url.endsWith(`/replies/${RPY_1}`)) {
        return new Promise<Response>((resolve) => {
          resolveRpy1Patch = resolve;
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_2}"]`)).not.toBeNull(),
    );

    // 1. Message edit inputs/buttons are disabled while PATCH is pending
    view.element.querySelector<HTMLButtonElement>(`[data-message-edit="${MSG_1}"]`)!.click();
    view.element.querySelector<HTMLInputElement>("[data-message-edit-title]")!.value = "Edited";
    view.element.querySelector<HTMLInputElement>("[data-message-edit-title]")!.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>(".prood-messages-edit-form")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    expect(view.element.querySelector<HTMLInputElement>("[data-message-edit-title]")?.disabled).toBe(true);
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-edit-body]")?.disabled).toBe(true);
    expect(view.element.querySelector<HTMLButtonElement>("[data-message-edit-save]")?.disabled).toBe(true);
    resolveMsgPatch(
      new Response(
        JSON.stringify({ contractVersion: 1, message: { ...msg1, title: "Edited", version: 2 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(".prood-message-detail-title")?.textContent).toBe("Edited"),
    );
    expect(view.element.querySelector("[data-message-edit-title]")).toBeNull();

    // 2. Reply 1 PATCH pending disables reply 1 edit form; opening reply 2 edit keeps reply 2 open when reply 1 finishes
    view.element.querySelector<HTMLButtonElement>(`[data-reply-edit="${RPY_1}"]`)!.click();
    const r1Ta = view.element.querySelector<HTMLTextAreaElement>("[data-reply-edit-body]")!;
    r1Ta.value = "Reply 1 edited";
    r1Ta.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>(`[data-message-reply="${RPY_1}"] .prood-messages-edit-form`)!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-reply-edit-body]")?.disabled).toBe(true);
    expect(view.element.querySelector<HTMLButtonElement>("[data-reply-edit-save]")?.disabled).toBe(true);

    // Open reply 2 edit while reply 1 PATCH is still pending
    view.element.querySelector<HTMLButtonElement>(`[data-reply-edit="${RPY_2}"]`)!.click();
    const r2Ta = view.element.querySelector<HTMLTextAreaElement>(`[data-message-reply="${RPY_2}"] [data-reply-edit-body]`)!;
    r2Ta.value = "Reply 2 draft";
    r2Ta.dispatchEvent(new Event("input"));

    resolveRpy1Patch(
      new Response(
        JSON.stringify({ contractVersion: 1, reply: { ...rpy1, body: "Reply 1 edited", version: 2 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_1}"]`)?.textContent).toContain("Reply 1 edited"),
    );
    // Reply 2 editor must remain open with its draft preserved
    expect(
      view.element.querySelector<HTMLTextAreaElement>(`[data-message-reply="${RPY_2}"] [data-reply-edit-body]`)?.value,
    ).toBe("Reply 2 draft");

    view.destroy();
  });

  it("Codex P2 #6: scopes conversion busy state per target so another message conversion form stays enabled", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "First", body: "Body 1", replyCount: 0 });
    const msg2 = makeMessage({ id: MSG_2, title: "Second", body: "Body 2", replyCount: 0 });
    let resolveConv1!: (r: Response) => void;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_2}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg2, replies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1, msg2], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_1}/convert-to-task`)) {
        return new Promise<Response>((resolve) => {
          resolveConv1 = resolve;
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-convert="${MSG_1}"]`)).not.toBeNull(),
    );
    expect(view.getSelectedMessageId()).toBe(MSG_1);

    // Start converting MSG_1 -> its form is disabled
    view.element.querySelector<HTMLButtonElement>(`[data-message-convert="${MSG_1}"]`)!.click();
    view.element.querySelector<HTMLFormElement>("[data-message-convert-form]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    expect(view.element.querySelector<HTMLButtonElement>("[data-message-convert-submit]")?.disabled).toBe(true);

    // Switch to MSG_2 while MSG_1 conversion is pending -> MSG_2 conversion form stays enabled
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_2}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-convert="${MSG_2}"]`)).not.toBeNull(),
    );
    view.element.querySelector<HTMLButtonElement>(`[data-message-convert="${MSG_2}"]`)!.click();
    expect(view.element.querySelector<HTMLInputElement>("[data-message-convert-title]")?.disabled).toBe(false);
    expect(view.element.querySelector<HTMLButtonElement>("[data-message-convert-submit]")?.disabled).toBe(false);

    resolveConv1(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          task: { id: TSK_1, title: "First" },
          message: { ...msg1, convertedTask: { id: TSK_1, issueKey: "LCH-1", title: "First", deleted: false } },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(view.element.querySelector<HTMLButtonElement>("[data-message-convert-submit]")?.disabled).toBe(false);
    view.destroy();
  });

  it("Codex P2 #7: keeps reply B convert form open when reply A finishes, and clears editor/convert state when deleting a reply", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "First", body: "Body 1", replyCount: 2 });
    const RPY_2 = "mry_01h0000000000000000000002" as ProjectMessageReplyId;
    const rpy1 = makeReply({ id: RPY_1, body: "Reply 1" });
    const rpy2 = makeReply({ id: RPY_2, body: "Reply 2", createdAt: "2026-12-21T01:05:00.000Z" });
    let resolveConvA!: (r: Response) => void;
    let detailCalls = 0;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        detailCalls += 1;
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [rpy1, rpy2] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_1}/convert-to-task`)) {
        return new Promise<Response>((resolve) => {
          resolveConvA = resolve;
        });
      }
      if (method === "DELETE" && url.includes(`/replies/${RPY_2}`)) {
        return new Response(
          JSON.stringify({ contractVersion: 1, replyId: RPY_2, deletedAt: "2026-12-22T00:00:00.000Z" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_2}"]`)).not.toBeNull(),
    );

    // 1. Start converting reply 1, open convert form for reply 2 -> resolving reply 1 keeps reply 2 form open
    view.element.querySelector<HTMLButtonElement>(`[data-reply-convert="${RPY_1}"]`)!.click();
    view.element.querySelector<HTMLFormElement>(`[data-message-reply="${RPY_1}"] [data-message-convert-form]`)!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    view.element.querySelector<HTMLButtonElement>(`[data-reply-convert="${RPY_2}"]`)!.click();
    const r2Title = view.element.querySelector<HTMLInputElement>(`[data-message-reply="${RPY_2}"] [data-message-convert-title]`)!;
    r2Title.value = "Keep Reply 2 Form";
    r2Title.dispatchEvent(new Event("input"));

    resolveConvA(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          task: { id: TSK_1, title: "Reply 1" },
          reply: { ...rpy1, convertedTask: { id: TSK_1, issueKey: "LCH-1", title: "Reply 1", deleted: false } },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_1}"] [data-message-open-task="${TSK_1}"]`)).not.toBeNull(),
    );
    expect(
      view.element.querySelector<HTMLInputElement>(`[data-message-reply="${RPY_2}"] [data-message-convert-title]`)?.value,
    ).toBe("Keep Reply 2 Form");

    // 2. Open edit on reply 2, then delete reply 2 -> SSE refresh must NOT remain deferred
    view.element.querySelector<HTMLButtonElement>(`[data-reply-edit="${RPY_2}"]`)!.click();
    view.element.querySelector<HTMLButtonElement>(`[data-reply-delete="${RPY_2}"]`)!.click();
    view.element.querySelector<HTMLButtonElement>(`[data-reply-delete-confirm="${RPY_2}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_2}"]`)).toBeNull(),
    );
    const beforeRefresh = detailCalls;
    window.dispatchEvent(new CustomEvent("prood:project-messages-refresh", { detail: {} }));
    await vi.waitFor(() => expect(detailCalls).toBe(beforeRefresh + 1));

    view.destroy();
  });

  it("Codex P2 #8: preserves intervening editor when new post completes and refreshes convert assignee options after members load", async () => {
    const i18n = createI18n({ locale: "en" });
    const PRJ_COLD = "prj_01h0000000000000000000099" as ProjectId;
    const msg1 = makeMessage({ id: MSG_1, projectId: PRJ_COLD, title: "Existing", body: "Body 1", replyCount: 0 });
    const msg2 = makeMessage({ id: MSG_2, projectId: PRJ_COLD, title: "Newly Created", body: "Body 2", replyCount: 0 });
    let resolveMembers!: (r: Response) => void;
    let resolveCreate!: (r: Response) => void;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Promise<Response>((resolve) => {
          resolveMembers = resolve;
        });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith("/messages")) {
        return new Promise<Response>((resolve) => {
          resolveCreate = resolve;
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: { ...makeProject("admin"), id: PRJ_COLD },
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-convert="${MSG_1}"]`)).not.toBeNull(),
    );

    // 1. Open convert form before members finish loading -> assignee select updates in place preserving title
    view.element.querySelector<HTMLButtonElement>(`[data-message-convert="${MSG_1}"]`)!.click();
    const convTitle = view.element.querySelector<HTMLInputElement>("[data-message-convert-title]")!;
    convTitle.value = "Keep Title";
    convTitle.dispatchEvent(new Event("input"));
    expect(
      view.element.querySelectorAll("[data-message-convert-assignee] option"),
    ).toHaveLength(1);

    resolveMembers(
      new Response(
        JSON.stringify({
          members: [
            { userId: USR_1, displayName: "Alice Late", email: "alice@example.com", role: "member" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() =>
      expect(
        view.element.querySelectorAll("[data-message-convert-assignee] option"),
      ).toHaveLength(2),
    );
    expect(view.element.querySelector<HTMLInputElement>("[data-message-convert-title]")?.value).toBe("Keep Title");

    // 2. Submit new message while convert form is open -> completing create keeps convert form intact & adds new row
    view.element.querySelector<HTMLButtonElement>("[data-messages-new]")!.click();
    const ct = view.element.querySelector<HTMLInputElement>("[data-messages-composer-title]")!;
    const cb = view.element.querySelector<HTMLTextAreaElement>("[data-messages-composer-body]")!;
    ct.value = "Newly Created";
    ct.dispatchEvent(new Event("input"));
    cb.value = "Body 2";
    cb.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>("[data-messages-composer]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    resolveCreate(
      new Response(JSON.stringify({ contractVersion: 1, message: msg2 }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-row="${MSG_2}"]`)).not.toBeNull(),
    );
    expect(view.getSelectedMessageId()).toBe(MSG_1);
    expect(view.element.querySelector<HTMLInputElement>("[data-message-convert-title]")?.value).toBe("Keep Title");

    view.destroy();
  });

  it("Codex P2 #9: prevents stale background detail reads from overwriting authoritative message and reply reactions", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "First", body: "Body 1", replyCount: 1, reactions: [] });
    const rpy1 = makeReply({ id: RPY_1, body: "Reply 1", reactions: [] });
    let detailCall = 0;
    let resolveStaleRefresh!: (r: Response) => void;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        detailCall += 1;
        if (detailCall === 2) {
          return new Promise<Response>((resolve) => {
            resolveStaleRefresh = resolve;
          });
        }
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [rpy1] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_1}/reactions`)) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            messageId: MSG_1,
            emoji: "thumbs_up",
            reacted: true,
            reactions: [{ emoji: "thumbs_up", count: 1, reactedByMe: true, sampleUsers: [{ id: USR_1, displayName: "Alice" }] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith(`/replies/${RPY_1}/reactions`)) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            replyId: RPY_1,
            emoji: "heart",
            reacted: true,
            reactions: [{ emoji: "heart", count: 1, reactedByMe: true, sampleUsers: [{ id: USR_1, displayName: "Alice" }] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_1}"]`)).not.toBeNull(),
    );

    // Trigger slow background detail refresh
    window.dispatchEvent(new CustomEvent("prood:project-messages-refresh", { detail: { projectId: PRJ, messageId: MSG_1 } }));
    await vi.waitFor(() => expect(detailCall).toBe(2));

    // Mutate both message and reply reactions while background refresh is in flight
    view.element.querySelector<HTMLButtonElement>(`[data-message-reactions="${MSG_1}"] [data-reaction-add]`)!.click();
    view.element.querySelector<HTMLButtonElement>(`[data-message-reactions="${MSG_1}"] [data-reaction-pick="thumbs_up"]`)!.click();
    view.element.querySelector<HTMLButtonElement>(`[data-reply-reactions="${RPY_1}"] [data-reaction-add]`)!.click();
    view.element.querySelector<HTMLButtonElement>(`[data-reply-reactions="${RPY_1}"] [data-reaction-pick="heart"]`)!.click();

    await vi.waitFor(() => {
      expect(view.element.querySelector(`[data-message-reactions="${MSG_1}"] [data-reaction-chip="thumbs_up"]`)).not.toBeNull();
      expect(view.element.querySelector(`[data-reply-reactions="${RPY_1}"] [data-reaction-chip="heart"]`)).not.toBeNull();
    });

    // Resolve stale background refresh with OLD empty reactions -> authoritative reactions MUST stay intact
    resolveStaleRefresh(
      new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [rpy1] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(view.element.querySelector(`[data-message-reactions="${MSG_1}"] [data-reaction-chip="thumbs_up"]`)).not.toBeNull();
    expect(view.element.querySelector(`[data-reply-reactions="${RPY_1}"] [data-reaction-chip="heart"]`)).not.toBeNull();

    view.destroy();
  });

  it("Codex P2 #10: preserves active reply composer DOM when initial detail load finishes mid-typing/IME", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "Cached", body: "Cached body", replyCount: 1 });
    const rpy1 = makeReply({ id: RPY_1, body: "Fetched reply" });
    let resolveDetail!: (r: Response) => void;
    let detailCalls = 0;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        detailCalls += 1;
        if (detailCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveDetail = resolve;
          });
        }
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [rpy1] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    // Cached message renders editable reply composer while initial detail GET is pending
    await vi.waitFor(() =>
      expect(view.element.querySelector("[data-message-reply-body]")).not.toBeNull(),
    );
    const ta = view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!;
    ta.dispatchEvent(new Event("focus"));
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value = "にほんご";
    ta.dispatchEvent(new Event("input"));

    resolveDetail(
      new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [rpy1] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    // Active textarea node is preserved intact while composing
    expect(view.element.querySelector("[data-message-reply-body]")).toBe(ta);
    expect(ta.value).toBe("にほんご");

    // Ending composition and blurring flushes pending refresh and renders fetched reply
    ta.dispatchEvent(new Event("compositionend"));
    ta.dispatchEvent(new Event("blur"));
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_1}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")?.value).toBe("にほんご");

    view.destroy();
  });

  it("Codex P2 #11: preserves restored ?message= URL when clearMessageUrl:false and invalidates stale detail GET after reply submit", async () => {
    const i18n = createI18n({ locale: "en" });
    const PRJ_2 = "prj_01h0000000000000000000002" as ProjectId;
    const msg1 = makeMessage({ id: MSG_1, title: "Topic", body: "Body", replyCount: 0 });
    const msg2 = makeMessage({ id: MSG_2, projectId: PRJ_2, title: "Other Project Topic", body: "Body 2", replyCount: 0 });
    const rpy1 = makeReply({ id: RPY_1, body: "Posted reply" });
    const urlChanges: Array<ProjectMessageId | null> = [];
    let detailCall = 0;
    let resolveStaleDetail!: (r: Response) => void;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        detailCall += 1;
        if (detailCall === 2) {
          return new Promise<Response>((resolve) => {
            resolveStaleDetail = resolve;
          });
        }
        return new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes(`/projects/${PRJ_2}/messages`)) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg2], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_1}/replies`)) {
        return new Response(JSON.stringify({ contractVersion: 1, reply: rpy1 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
      onMessageUrlChange: (id) => urlChanges.push(id),
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector("[data-message-reply-body]")).not.toBeNull(),
    );

    // 1. Start slow background detail GET, then submit reply -> stale GET must NOT roll back posted reply or count
    window.dispatchEvent(new CustomEvent("prood:project-messages-refresh", { detail: { projectId: PRJ, messageId: MSG_1 } }));
    await vi.waitFor(() => expect(detailCall).toBe(2));

    const ta = view.element.querySelector<HTMLTextAreaElement>("[data-message-reply-body]")!;
    ta.value = "Posted reply";
    ta.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>("[data-message-reply-form]")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-reply="${RPY_1}"]`)).not.toBeNull(),
    );
    expect(view.element.querySelector(".prood-message-replies-heading")?.textContent).toContain("1");

    resolveStaleDetail(
      new Response(JSON.stringify({ contractVersion: 1, message: msg1, replies: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(view.element.querySelector(`[data-message-reply="${RPY_1}"]`)).not.toBeNull();
    expect(view.element.querySelector(".prood-message-replies-heading")?.textContent).toContain("1");

    // 2. Switching context with clearMessageUrl:false preserves restored ?message= URL
    urlChanges.length = 0;
    view.setContext({
      workspaceId: WS,
      project: { ...makeProject("admin"), id: PRJ_2 },
      clearMessageUrl: false,
    });
    expect(urlChanges).toEqual([]);

    // Default clearMessageUrl still clears URL on normal project switch
    view.setContext({
      workspaceId: WS,
      project: makeProject("admin"),
    });
    expect(urlChanges).toEqual([null]);

    view.destroy();
  });

  it("defers silent detail refresh while reaction picker is open or reaction POST is pending, then flushes cleanly", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "Initial title", body: "Body 1", replyCount: 0, reactions: [] });
    const msgUpdated = makeMessage({
      id: MSG_1,
      title: "Refreshed title",
      body: "Body 1",
      version: 2,
      replyCount: 0,
      reactions: [],
    });
    const thumbsUp = [
      {
        emoji: "thumbs_up" as const,
        count: 1,
        reactedByMe: true,
        sampleUsers: [{ userId: USR_1, displayName: "Admin" }],
      },
    ];
    let detailCalls = 0;
    let serveUpdated = false;
    let serverReactions: typeof thumbsUp = [];
    let resolveReactionPost!: (r: Response) => void;
    let holdDetail: Promise<void> | undefined;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        detailCalls += 1;
        const base = serveUpdated ? msgUpdated : msg1;
        if (holdDetail) await holdDetail;
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            message: { ...base, reactions: serverReactions },
            replies: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.includes("/messages")) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            items: [serveUpdated ? msgUpdated : msg1],
            nextCursor: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.includes(`/messages/${MSG_1}/reactions`)) {
        return new Promise<Response>((resolve) => {
          resolveReactionPost = resolve;
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(".prood-message-detail-title")?.textContent).toBe("Initial title"),
    );
    const initialCalls = detailCalls;

    // 1. Open reaction picker -> refresh event must NOT fetch detail or close picker
    view.element.querySelector<HTMLButtonElement>(".prood-message-detail-card [data-reaction-add]")!.click();
    expect(view.element.querySelector(".prood-message-detail-card [data-reaction-picker]")).not.toBeNull();

    serveUpdated = true;
    window.dispatchEvent(
      new CustomEvent("prood:project-messages-refresh", { detail: { projectId: PRJ, messageId: MSG_1 } }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(detailCalls).toBe(initialCalls);
    expect(view.element.querySelector(".prood-message-detail-card [data-reaction-picker]")).not.toBeNull();

    // 2. Escape closes picker and flushes the deferred silent refresh
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(view.element.querySelector(".prood-message-detail-card [data-reaction-picker]")).toBeNull();
    await vi.waitFor(() => {
      expect(detailCalls).toBe(initialCalls + 1);
      expect(view.element.querySelector(".prood-message-detail-title")?.textContent).toBe("Refreshed title");
    });

    // 3. Re-open picker, queue refresh, pick thumbs_up -> stays deferred until POST settles, then flushes & keeps chip
    const beforePickCalls = detailCalls;
    view.element.querySelector<HTMLButtonElement>(".prood-message-detail-card [data-reaction-add]")!.click();
    expect(view.element.querySelector(".prood-message-detail-card [data-reaction-picker]")).not.toBeNull();

    window.dispatchEvent(
      new CustomEvent("prood:project-messages-refresh", { detail: { projectId: PRJ, messageId: MSG_1 } }),
    );
    view.element
      .querySelector<HTMLButtonElement>('.prood-message-detail-card [data-reaction-pick="thumbs_up"]')!
      .click();
    await new Promise((r) => setTimeout(r, 15));
    expect(detailCalls).toBe(beforePickCalls);

    serverReactions = thumbsUp;
    resolveReactionPost(
      new Response(JSON.stringify({ contractVersion: 1, reactions: thumbsUp }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await vi.waitFor(() => {
      expect(detailCalls).toBe(beforePickCalls + 1);
      expect(view.element.querySelector('.prood-message-detail-card [data-reaction-chip="thumbs_up"]')).not.toBeNull();
    });

    // 4. A GET already in flight when the picker opens must leave its DOM intact.
    const beforeRead = detailCalls;
    let release!: () => void;
    holdDetail = new Promise<void>(resolve => { release = resolve; });
    view.refresh();
    await vi.waitFor(() => expect(detailCalls).toBe(beforeRead + 1));
    view.element.querySelector<HTMLButtonElement>(".prood-message-detail-card [data-reaction-add]")!.click();
    const picker = view.element.querySelector(".prood-message-detail-card [data-reaction-picker]");
    expect(picker).not.toBeNull();
    holdDetail = undefined;
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(view.element.querySelector(".prood-message-detail-card [data-reaction-picker]")).toBe(picker);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(detailCalls).toBe(beforeRead + 2));

    view.destroy();
  });

  it("Codex P2 #5032477568: ignores stale overlapping list GET after create and pin, then reconciles via fresh list GET", async () => {
    const i18n = createI18n({ locale: "en" });
    const msg1 = makeMessage({ id: MSG_1, title: "First", body: "Body 1", pinnedAt: null, version: 1 });
    const msg1Pinned = makeMessage({
      id: MSG_1,
      title: "First",
      body: "Body 1",
      pinnedAt: "2026-12-22T00:00:00.000Z",
      version: 2,
    });
    const msg2 = makeMessage({ id: MSG_2, title: "Created Msg", body: "Body 2", pinnedAt: null, version: 1 });
    let listCalls = 0;
    let resolveStaleCreateList!: (r: Response) => void;
    let resolveStalePinList!: (r: Response) => void;
    let currentServerItems: ProjectMessageDto[] = [msg1];

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_1}`)) {
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            message: currentServerItems.find((m) => m.id === MSG_1) ?? msg1,
            replies: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.endsWith(`/messages/${MSG_2}`)) {
        return new Response(
          JSON.stringify({ contractVersion: 1, message: msg2, replies: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.includes("/messages")) {
        listCalls += 1;
        if (listCalls === 2) {
          return new Promise<Response>((resolve) => {
            resolveStaleCreateList = resolve;
          });
        }
        if (listCalls === 4) {
          return new Promise<Response>((resolve) => {
            resolveStalePinList = resolve;
          });
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, items: currentServerItems, nextCursor: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith("/messages")) {
        currentServerItems = [msg2, msg1];
        return new Response(
          JSON.stringify({ contractVersion: 1, message: msg2 }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith(`/messages/${MSG_1}/pin`)) {
        currentServerItems = [msg1Pinned, msg2];
        return new Response(
          JSON.stringify({ contractVersion: 1, message: msg1Pinned }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const view = renderProjectMessagesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-message-row="${MSG_1}"]`)).not.toBeNull(),
    );

    // 1. Overlapping list GET starts before create; resolves AFTER create succeeds -> MSG_2 must remain
    window.dispatchEvent(new CustomEvent("prood:project-messages-refresh", { detail: { projectId: PRJ } }));
    await vi.waitFor(() => expect(listCalls).toBe(2));

    view.element.querySelector<HTMLButtonElement>("[data-messages-new]")!.click();
    const titleInput = view.element.querySelector<HTMLInputElement>("[data-messages-composer-title]")!;
    const bodyInput = view.element.querySelector<HTMLTextAreaElement>("[data-messages-composer-body]")!;
    titleInput.value = "Created Msg";
    titleInput.dispatchEvent(new Event("input"));
    bodyInput.value = "Body 2";
    bodyInput.dispatchEvent(new Event("input"));
    view.element.querySelector<HTMLFormElement>(".prood-messages-composer")!.dispatchEvent(
      new Event("submit", { cancelable: true }),
    );

    await vi.waitFor(() => {
      expect(view.element.querySelector(`[data-message-row="${MSG_2}"]`)).not.toBeNull();
      expect(listCalls).toBe(3);
    });

    // Resolve stale list GET containing only [msg1]
    resolveStaleCreateList(
      new Response(JSON.stringify({ contractVersion: 1, items: [msg1], nextCursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(view.element.querySelector(`[data-message-row="${MSG_2}"]`)).not.toBeNull();
    expect(view.element.querySelector(`[data-message-row="${MSG_1}"]`)).not.toBeNull();

    // 2. Select MSG_1, start overlapping list GET before pin; resolves AFTER pin -> pin badge must remain
    view.element.querySelector<HTMLButtonElement>(`[data-message-row="${MSG_1}"]`)!.click();
    await vi.waitFor(() =>
      expect(view.element.querySelector("[data-message-pin]")?.getAttribute("data-message-pin")).toBe(MSG_1),
    );
    window.dispatchEvent(new CustomEvent("prood:project-messages-refresh", { detail: { projectId: PRJ } }));
    await vi.waitFor(() => expect(listCalls).toBe(4));

    view.element.querySelector<HTMLButtonElement>("[data-message-pin]")!.click();
    await vi.waitFor(() => {
      expect(view.element.querySelector(`[data-message-row="${MSG_1}"] .prood-message-pin-badge`)).not.toBeNull();
      expect(listCalls).toBe(5);
    });

    resolveStalePinList(
      new Response(JSON.stringify({ contractVersion: 1, items: [msg2, msg1], nextCursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(view.element.querySelector(`[data-message-row="${MSG_1}"] .prood-message-pin-badge`)).not.toBeNull();

    view.destroy();
  });
});
