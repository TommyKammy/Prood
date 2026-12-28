import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, TaskCommentResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, USER_PASSWORD, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, inviteUser, startE2EServer, type E2EServer,
} from "./helpers.js";

if (process.env.PROOD_TIMELINE_CHROME === "1") test.use({ channel: "chrome" });
test.describe.configure({ mode: "parallel" });

async function setup(server: E2EServer) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "studio");
  const project = await createProject(server, jar, ws.id, "Timeline");
  const task = await createTask(server, jar, project.id, { title: "Navigation" });
  const path = "/api/v1/tasks/" + task.id;
  const post = async (body: string) => (await api<TaskCommentResponse>(
    server.baseURL, path + "/comments", { method: "POST", jar, json: { body } },
  )).data.comment.id;
  const open = async (page: Page, email: string, password: string) => {
    expect((await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      // A second sign-in after revocation can coincide with the server's
      // idle socket close. Keep the browser cookies, not the API connection.
      headers: { origin: server.baseURL, connection: "close" }, data: { email, password },
    })).ok()).toBe(true);
    const response = await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list");
    await page.locator("[data-task-row=" + task.id + "] [data-list-open-task]").first().click();
    return response;
  };
  return { jar, ws, path, post, open };
}

for (const missing of [false, true]) {
  test("cancel comment restoration from " + (missing ? "a deleted anchor" : "an empty list"), async ({ page }) => {
    const server = await startE2EServer();
    try {
      const { path, post, open } = await setup(server);
      const replacement = await post("Replacement");
      const original = await post("Original");
      const first = await post("First target");
      const next = await post("Second target");

      // Keep the host's real scope, permissions and comment IDs. Model disjoint
      // windows, with the return anchor gone by the time it is requested.
      let lists = 0;
      const anchors: string[] = [];
      await page.route("**" + path + "/timeline?*", async route => {
        const params = new URL(route.request().url()).searchParams;
        const anchor = params.get("anchorId");
        if (anchor) anchors.push(anchor);
        const response = await route.fetch();
        const json = await response.json();
        if (!anchor) lists++;
        const keep = anchor
          ? (anchor === original ? null : anchor)
          : lists > 1 ? replacement : missing ? original : null;
        json.page.entries = json.page.entries.filter((e: { id: string }) => e.id === keep);
        await route.fulfill({ response, json });
      });

      await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
      const timeline = page.locator("aside[data-task-pane] timeline-kit");
      await expect(timeline.locator("textarea")).toBeEnabled();
      await expect(timeline.locator("select").first()).toHaveValue("comment.created");
      const result = await timeline.evaluate(async (node, args) => {
        type Result = Promise<{ status: string }>;
        const view = node as HTMLElement & {
          revealEntry(target: { entryId: string }, options?: { clearFilter: boolean }): Result;
          restorePosition(options: { signal: AbortSignal }): Result;
          findVisibleEntry(id: string): HTMLElement | null;
        };
        const shown = await view.revealEntry({ entryId: args.first }, { clearFilter: true });
        if (shown.status !== "shown") throw Error("Initial navigation: " + shown.status);

        // Simulate a transport that ignores AbortSignal and completes the
        // fallback list request only after cancellation or newer navigation.
        const fetch = window.fetch;
        let release!: () => void, started!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const pending = new Promise<void>(resolve => { started = resolve; });
        window.fetch = async (input, init) => {
          const url = new URL(String(input), location.href);
          if (url.pathname !== args.path + "/timeline" || url.searchParams.has("anchorId"))
            return fetch(input, init);
          const response = await fetch(input, { ...init, signal: null });
          const body = await response.arrayBuffer();
          started();
          await wait;
          return new Response(body, { status: response.status, headers: response.headers });
        };
        try {
          const abort = new AbortController();
          const restore = view.restorePosition({ signal: abort.signal });
          await Promise.race([pending, restore.then(r => { throw Error("No fallback: " + r.status); })]);
          if (args.missing) {
            const newer = await view.revealEntry({ entryId: args.next });
            if (newer.status !== "shown") throw Error("New navigation: " + newer.status);
          } else abort.abort();
          release();
          const restored = await restore;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const row = view.findVisibleEntry(args.missing ? args.next : args.first);
          return { restored: restored.status, focused: row?.matches(":focus") };
        } finally {
          release();
          window.fetch = fetch;
        }
      }, { first, next, path, missing });
      expect(lists).toBe(2);
      expect(anchors).toEqual(missing ? [first, original, next] : [first]);
      expect(result).toEqual({ restored: "cancelled", focused: true });
      await expect(timeline.locator("select").first()).toHaveValue("");
      await expect(timeline.locator("[part~=comment]")).toHaveCount(1);
      await expect(timeline.locator("[part~=comment]")).toContainText(missing ? "Second target" : "First target");
    } finally { await server.close(); }
  });
}

test("comment navigation retries a network failure and clears revoked content under Trusted Types", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const { jar, ws, path, post, open } = await setup(server);
    const member = await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    const memberId = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar: member })).data.user.id;
    const target = await post("First private comment");
    await post("Latest private comment");

    const violations: string[] = [];
    page.on("console", msg => {
      if (msg.text().startsWith("CSP violation ")) violations.push(msg.text());
    });
    await page.addInitScript(() => document.addEventListener("securitypolicyviolation",
      e => console.error("CSP violation " + e.effectiveDirective)));
    await page.route(server.baseURL + "/?*", async route => {
      const response = await route.fetch();
      const headers = response.headers();
      headers["content-security-policy"] += "; require-trusted-types-for 'script'; trusted-types 'none'";
      await route.fulfill({ response, headers });
    });
    let anchors = 0;
    await page.route("**" + path + "/timeline?*", async route => {
      const endpoint = new URL(route.request().url());
      if (endpoint.searchParams.has("anchorId")) {
        if (++anchors === 1) return route.abort("internetdisconnected");
      } else endpoint.searchParams.set("limit", "1");
      await route.continue({ url: endpoint.href });
    });
    const response = await open(page, MEMBER_EMAIL, USER_PASSWORD);
    expect(response?.headers()["content-security-policy"]).toContain("require-trusted-types-for");
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    const comments = timeline.locator("[part~=comment]");
    await expect(comments).toContainText("Latest private comment");
    await timeline.locator("[data-comment-mode=markdown]").click();
    const input = timeline.locator("textarea");
    await input.fill("Unsent draft");
    const navigate = () => timeline.evaluate(async (el, entryId) => {
      const view = el as HTMLElement & {
        revealEntry(target: { entryId: string }): Promise<{ status: string }>;
      };
      return (await view.revealEntry({ entryId })).status;
    }, target);
    expect(await navigate()).toBe("failed");
    await expect(input).toHaveValue("Unsent draft");
    expect(await navigate()).toBe("shown");
    expect(anchors).toBe(2);
    await expect(comments.first()).toContainText("First private comment");
    await expect(input).toHaveValue("Unsent draft");

    const membership = "/api/v1/workspaces/" + ws.id + "/members/" + memberId;
    expect((await api(server.baseURL, membership, { method: "PATCH", jar, json: {
      role: "viewer", expectedMembershipVersion: (await api<{ members: { userId: string; membershipVersion: string }[] }>(
        server.baseURL, `/api/v1/workspaces/${ws.id}/members`, { jar },
      )).data.members.find(m => m.userId === memberId)!.membershipVersion,
    } })).status).toBe(200);
    await expect(page.locator("[data-task-pane-viewer]")).toBeVisible();
    await expect(timeline.locator("textarea:enabled")).toHaveCount(0);
    await expect(comments.first()).toBeVisible();
    expect((await api(server.baseURL, membership + "/disable", { method: "POST", jar, json: {} })).status).toBe(200);
    await expect(comments).toHaveCount(0);
    expect(violations).toEqual([]);
  } finally { await server.close(); }
});

test("recent activity opens the nearest window, preserves the draft and restores comments", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
  try {
    const { path, post, open } = await setup(server);
    for (let i = 0; i < 65; i++) await post("History #" + i);
    const calls: string[] = [];
    page.on("request", req => {
      if (req.url().includes(path + "/timeline/")) calls.push(new URL(req.url()).pathname);
    });
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    await timeline.locator("[data-comment-mode=markdown]").click();
    const input = timeline.locator("textarea");
    const comments = timeline.locator("[part~=comment]");
    await expect(comments.first()).toContainText("History #64");
    await input.fill("下書きを保持");
    const trigger = page.locator("[data-timeline-recent]");
    const panel = page.locator("[data-timeline-summary]");
    const bucket = panel.getByRole("button", { name: /^(Comments|コメント) 65$/ });
    expect(calls).toEqual([]);
    await page.route("**/timeline/summary?*", route => route.abort(), { times: 1 });
    await trigger.click();
    await expect(panel).toContainText(/Could not load|集計できません/);
    await panel.getByRole("button", { name: /Refresh|再集計/ }).click();
    await expect(bucket).toBeVisible();
    await panel.getByRole("button", { name: /7 days|7日間/ }).click();
    await expect(bucket).toBeVisible();
    await bucket.click();
    await expect(page.locator("[data-discussion=activity]")).toHaveAttribute("aria-pressed", "true");
    await expect(comments.first()).toContainText("History #0");
    const newer = timeline.getByRole("button", { name: /Show newer activity|この後の履歴/ });
    await newer.click();
    await expect(comments.first()).toContainText("History #49");
    await expect(comments.last()).toContainText("History #0");
    await newer.click();
    await expect(comments.first()).toContainText("History #64");
    await expect(comments.last()).toContainText("History #49");
    await expect(newer).toBeHidden();
    expect(calls.filter(p => p.endsWith("/newer"))).toHaveLength(2);
    await page.locator("[data-timeline-restore]").click();
    await expect(page.locator("[data-discussion=comments]")).toHaveAttribute("aria-pressed", "true");
    await expect(input).toHaveValue("下書きを保持");
    await expect(timeline.locator("select").first()).toHaveValue("comment.created");
    await expect(bucket).toBeVisible();
    await page.route("**/timeline/summary?*", route => route.fulfill({ status: 403, json: {} }));
    await panel.getByRole("button", { name: /Refresh|再集計/ }).click();
    await expect(panel.locator("section")).toHaveCount(0);
    await expect(comments).toHaveCount(0);
    await expect(trigger).toBeHidden();
  } finally {
    await server.close();
  }
});

for (const navigation of [false, true]) {
  test("keyboard navigation to the first activity preserves the comment selection on a narrow screen, helper=" + navigation, async ({ page }) => {
    const server = await startE2EServer({ timelineHistory: { newer: true, summary: true, navigation, bookmark: navigation } });
    try {
      const { post, open } = await setup(server);
      await post("First comment");
      await post("Current comment");
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
      const timeline = page.locator("aside[data-task-pane] timeline-kit");
      await timeline.locator("[data-comment-mode=markdown]").click();
      const input = timeline.locator("textarea");
      const draft = "確認 @" + MEMBER_EMAIL + " 追記";
      await input.fill(draft);
      await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(3, el.value.length - 3));
      const recent = page.locator("[data-timeline-recent]");
      await recent.press("Enter");
      const panel = page.locator("[data-timeline-summary]");
      const activity = panel.getByRole("button", { name: /^(Activities|活動) 1$/ });
      await expect(activity).toBeVisible();
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await activity.press("Enter");
      await expect(timeline.locator("[part~=activity]")).toBeFocused();
      await expect(page.locator("[data-discussion=activity]")).toHaveAttribute("aria-pressed", "true");
      await page.locator("[data-timeline-restore]").press("Enter");
      await expect(timeline.locator("[part~=comment]").first()).toContainText("Current comment");
      await expect(timeline.locator("select").first()).toHaveValue("comment.created");
      await expect(input).toHaveValue(draft);
      expect(await input.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]))
        .toEqual([3, draft.length - 3]);
      await expect(activity).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(recent).toBeFocused();
    } finally { await server.close(); }
  });
}

test("history rejects a different workspace and discards a late summary on tab change", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const release = barrier();
  try {
    const { post, open, jar, path } = await setup(server);
    const other = await createWorkspace(server, jar, "Other", "other");
    const id = await post("Original workspace only");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const trigger = page.locator("[data-timeline-recent]");
    const panel = page.locator("[data-timeline-summary]");
    await expect(trigger).toBeVisible();
    for (const query of ["summary?periodHours=24", "newer?limit=2&anchorId=" + id]) {
      const result = await page.request.get(server.baseURL + path + "/timeline/" + query + "&workspaceId=" + other.id);
      expect(result.status()).toBe(404);
      expect(result.headers()["x-prood-timeline"]).toBeUndefined();
      expect(await result.text()).not.toContain(id);
    }
    const held = barrier();
    const sent = barrier();
    await page.route("**/timeline/summary?*", async route => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
      sent.resolve();
    }, { times: 1 });
    await trigger.click();
    await held.promise;
    await page.locator("[data-discussion=activity]").click();
    release.resolve();
    await sent.promise;
    await expect(panel.locator("section")).toHaveCount(0);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("aside[data-task-pane] timeline-kit [part~=comment]")).toContainText("Original workspace only");
    await trigger.click();
    await expect(panel.getByRole("button", { name: /^(Comments|コメント) 1$/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(panel.locator("section")).toHaveCount(0);
  } finally {
    release.resolve();
    await server.close();
  }
});

test("a summary for a different viewer clears the previous timeline and draft", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
  try {
    const { post, open } = await setup(server);
    await post("Previous viewer only");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    await expect(timeline.locator("[part~=comment]")).toContainText("Previous viewer only");
    await timeline.locator("[data-comment-mode=markdown]").click();
    await timeline.locator("textarea").fill("Private unsent text");
    const recent = page.locator("[data-timeline-recent]");
    const panel = page.locator("[data-timeline-summary]");
    await recent.click();
    await expect(panel.getByRole("button", { name: /^(Comments|コメント) 1$/ })).toBeVisible();
    await page.route("**/timeline/summary?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.summary.accessVersion += "-changed";
      await route.fulfill({ response, json });
    }, { times: 1 });
    await panel.getByRole("button", { name: /Refresh|再集計/ }).click();
    await expect(recent).toBeHidden();
    await expect(panel.locator("section")).toHaveCount(0);
    await expect(timeline.locator("[part~=comment], textarea")).toHaveCount(0);
  } finally { await server.close(); }
});

test("disabled summary and revoked navigation clear auxiliary controls", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
  try {
    const { post, open } = await setup(server);
    await post("Visible before revocation");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    const trigger = page.locator("[data-timeline-recent]");
    const panel = page.locator("[data-timeline-summary]");
    const restore = page.locator("[data-timeline-restore]");
    await page.route("**/timeline/summary?*", route => route.fulfill({ status: 501, json: {} }), { times: 1 });
    await trigger.click();
    await expect(trigger).toBeHidden();
    await expect(timeline.locator("[part~=comment]")).toContainText("Visible before revocation");
    await page.locator(".prood-discussion-refresh").click();
    await trigger.click();
    await panel.getByRole("button", { name: /^(Comments|コメント) 1$/ }).click();
    await expect(restore).toBeVisible();
    await page.route("**/timeline/newer?*", route => route.fulfill({ status: 403, json: {} }));
    await timeline.getByRole("button", { name: /Show newer activity|この後の履歴/ }).click();
    await expect(timeline.locator("[part~=comment]")).toHaveCount(0);
    await expect(restore).toBeHidden();
    await expect(trigger).toBeHidden();
    await expect(panel.locator("section")).toHaveCount(0);
  } finally {
    await server.close();
  }
});

for (const newer of [false, true]) {
  test("optional history rollout with newer=" + newer, async ({ page }) => {
    const server = await startE2EServer({ timelineHistory: { newer, summary: !newer } });
    try {
      const { path, post, open, ws } = await setup(server);
      const id = await post("Oldest");
      const calls: string[] = [];
      page.on("request", req => {
        if (/history-.*\.js|timeline\/(summary|newer)/.test(req.url())) calls.push(req.url());
      });
      await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
      const timeline = page.locator("aside[data-task-pane] timeline-kit");
      await expect(timeline.locator("[part~=comment]")).toContainText("Oldest");
      await expect(page.locator("[data-timeline-recent]")).toBeHidden();
      await timeline.evaluate(async (el, entryId) => {
        const kit = el as HTMLElement & { revealEntry(t: { entryId: string }, opts: { revalidate: true }): Promise<unknown> };
        await kit.revealEntry({ entryId }, { revalidate: true });
      }, id);
      await expect(timeline.getByRole("button", { name: /Show newer activity|この後の履歴/ })).toBeVisible({ visible: newer });
      expect(calls).toEqual([]);
      const disabled = await page.request.get(server.baseURL + path + "/timeline/summary?workspaceId=" + ws.id + "&periodHours=24");
      expect(disabled.status()).toBe(501);
    } finally {
      await server.close();
    }
  });
}

test("mixed v0.3 and v0.4 builds retain basic navigation and posting", async ({ page }) => {
  const webDistDir = process.env.PROOD_TIMELINE_OTHER_WEB;
  test.skip(!webDistDir, "Requires the other prebuilt web client");
  if (!webDistDir) return;
  const server = await startE2EServer({ webDistDir, timelineHistory: { newer: true, summary: true } });
  try {
    const { path, post, open } = await setup(server);
    const oldest = await post("Mixed versions");
    const calls: string[] = [];
    page.on("request", req => {
      if (req.url().includes(path + "/timeline/")) calls.push(new URL(req.url()).pathname);
    });
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    await expect(timeline.locator("[part~=comment]")).toContainText("Mixed versions");
    await expect(page.locator("[data-timeline-recent]")).toBeHidden();
    expect(await timeline.evaluate(async (node, entryId) => {
      const kit = node as HTMLElement & {
        revealEntry(t: { entryId: string }, opts: { revalidate: true }): Promise<{status: string}>;
      };
      return (await kit.revealEntry({ entryId }, { revalidate: true })).status;
    }, oldest)).toBe("shown");
    await expect(timeline.getByRole("button", { name: /Show newer activity|この後の履歴/ })).toBeHidden();
    await timeline.locator("textarea").fill("Still writable");
    await timeline.locator("[part~=submit-button]").click();
    await expect(timeline.getByText("Still writable", { exact: true })).toBeVisible();
    expect(calls.some(p => p.endsWith("/newer") || p.endsWith("/summary"))).toBe(false);
  } finally {
    await server.close();
  }
});

for (const stopSummary of [false, true]) {
  test(stopSummary ? "disabling summary keeps the current return point" :
    "a manual tab change starts a new history navigation sequence", async ({ page }) => {
    const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
    try {
      const { post, open } = await setup(server);
      await post("First");
      await post("Last");
      await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
      const timeline = page.locator("aside[data-task-pane] timeline-kit");
      const recent = page.locator("[data-timeline-recent]");
      const restore = page.locator("[data-timeline-restore]");
      const panel = page.locator("[data-timeline-summary]");
      const comments = page.locator("[data-discussion=comments]");
      const activity = page.locator("[data-discussion=activity]");
      const jump = async () => {
        await recent.click();
        await panel.getByRole("button", { name: /^(Comments|コメント) 2$/ }).click();
        await expect(restore).toBeVisible();
        await expect(timeline.locator("[part~=comment]").first()).toContainText("First");
      };
      await expect(timeline.locator("[part~=comment]").first()).toContainText("Last");
      await timeline.locator("[data-comment-mode=markdown]").click();
      await timeline.locator("textarea").fill("編集中");
      await jump();
      if (stopSummary) {
        await page.route("**/timeline/summary?*", route => route.fulfill({ status: 501, json: { code: "UNSUPPORTED" } }));
        await panel.getByRole("button", { name: /Refresh|再集計/ }).click();
        await expect(recent).toBeHidden();
        await expect(restore).toBeVisible();
        await timeline.getByRole("button", { name: /Show newer activity|この後の履歴/ }).click();
        await expect(timeline.locator("[part~=comment]").first()).toContainText("Last");
      } else {
        await comments.click();
        await expect(timeline.locator("[part~=comment]")).toHaveCount(2);
        await activity.click();
        await expect(timeline.locator("[part~=activity]")).toHaveCount(1);
        await jump();
      }
      await restore.click();
      await expect(restore).toBeHidden();
      await expect(stopSummary ? comments : activity).toHaveAttribute("aria-pressed", "true");
      await expect(timeline.locator("select").first()).toHaveValue(stopSummary ? "comment.created" : "");
      await expect(timeline.locator("[part~=activity]")).toHaveCount(stopSummary ? 0 : 1);
      await expect(timeline.locator("textarea")).toHaveValue("編集中");
    } finally { await server.close(); }
  });
}

const saveName = /Bookmark here|ここにしおり/;
const resumeName = /Resume bookmark|しおりから再開/;
const removeName = /Remove bookmark|しおりを外す/;

test("leaving the resume button while its module loads does not reopen history", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true, navigation: true, bookmark: true } });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { open, post } = await setup(server);
    await post("First bookmark");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const tools = page.locator("[data-timeline-bookmark]");
    const resume = tools.getByRole("button", { name: resumeName });
    await page.locator("[data-comment-mode=markdown]").click();
    const draft = page.locator("aside[data-task-pane] timeline-kit textarea");
    const reads: string[] = [];
    page.on("request", r => { if (r.url().includes("/timeline/bookmark")) reads.push(r.method()); });
    await page.route("**/bookmark-*.js", async route => { await gate; await route.continue(); });
    const chunk = page.waitForRequest("**/bookmark-*.js");
    await resume.press("Enter");
    await chunk;
    await draft.fill("Continue typing");
    release();
    await expect(tools.getByRole("button", { name: removeName })).toBeVisible();
    await expect(draft).toBeFocused();
    expect(reads).toEqual([]);
    await resume.press("Enter");
    await expect(tools).toContainText(/No bookmark|しおりはありません/);
    expect(reads).toEqual(["GET"]);

    // The second import is also a cancellation boundary, after the store GET.
    await page.getByRole("button", { name: saveName }).first().click();
    await expect(tools).toContainText(/Saved|保存しました/);
    const navigation = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/navigation-*.js", async route => { await navigation; await route.continue(); });
    const moduleRequest = page.waitForRequest("**/navigation-*.js");
    await resume.press("Enter");
    await moduleRequest;
    await draft.fill("Still typing");
    await draft.dispatchEvent("compositionstart", { data: "" });
    await draft.evaluate((input: HTMLTextAreaElement) => {
      input.setRangeText("変換中", input.value.length, input.value.length, "select");
      input.dispatchEvent(new InputEvent("input", {
        data: "変換中", inputType: "insertCompositionText", isComposing: true, bubbles: true,
      }));
    });
    release();
    await expect(tools.locator("output")).toBeEmpty();
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("Still typing変換中");
    expect(await draft.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd)))
      .toBe("変換中");
    await draft.dispatchEvent("compositionend", { data: "変換中" });
    await expect(page.locator("[data-timeline-restore]")).toBeHidden();
    await resume.press("Enter");
    await expect(tools).toContainText(/Resumed|再開しました/);
  } finally { release(); await server.close(); }
});

test("personal bookmark on another author's comment survives reload, respects a downgrade and clears on revocation", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true, navigation: true, bookmark: true } });
  try {
    const { jar, ws, path, post, open } = await setup(server);
    const member = await inviteUser(server, jar, ws.id, MEMBER_EMAIL, "member");
    const user = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar: member })).data.user.id;
    await post("First personal position");
    for (let i = 1; i < 65; i++) await post("Entry " + i);
    const reads: string[] = [];
    page.on("request", r => {
      if (r.url().includes(path + "/timeline/bookmark")) reads.push(r.method());
      if (r.url().includes("anchorId=")) reads.push("anchor");
    });
    await open(page, MEMBER_EMAIL, USER_PASSWORD);
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
    const tools = page.locator("[data-timeline-bookmark]");
    const first = timeline.locator("[part~=comment]").first();
    const resume = tools.getByRole("button", { name: resumeName });
    await expect(first).toContainText("Entry 64");
    expect(reads).toEqual([]);
    await page.locator("[data-timeline-recent]").click();
    await page.getByRole("button", { name: /^(Comments|コメント) 65$/ }).click();
    await expect(first).toContainText("First personal position");
    const save = timeline.getByRole("button", { name: saveName }).first();
    await save.press("Enter");
    await expect(tools).toContainText(/Saved|保存しました/);
    await expect(save).toBeFocused();
    expect(reads.slice(-2)).toEqual(["GET", "PUT"]);
    await page.reload();
    await expect(first).toContainText("Entry 64");
    await timeline.locator("[data-comment-mode=markdown]").click();
    await timeline.locator("textarea").fill("Keep this draft");
    reads.length = 0;
    await resume.press("Enter");
    await expect(tools).toContainText(/Resumed|再開しました/);
    expect(reads).toEqual(["GET", "anchor"]);
    await expect(first).toContainText("First personal position");
    await expect(timeline.locator("[part~=entry]").first()).toBeFocused();
    await timeline.getByRole("button", { name: /Show newer activity|この後の履歴/ }).click();
    await expect(first).toContainText("Entry 49");
    await page.locator("[data-timeline-restore]").click();
    await expect(first).toContainText("Entry 64");
    await expect(timeline.locator("textarea")).toHaveValue("Keep this draft");
    await expect(page.locator("[data-discussion=comments]")).toHaveAttribute("aria-pressed", "true");
    const membership = "/api/v1/workspaces/" + ws.id + "/members/" + user;
    expect((await api(server.baseURL, membership, { method: "PATCH", jar, json: {
      role: "viewer", expectedMembershipVersion: (await api<{ members: { userId: string; membershipVersion: string }[] }>(
        server.baseURL, `/api/v1/workspaces/${ws.id}/members`, { jar },
      )).data.members.find(m => m.userId === user)!.membershipVersion,
    } })).status).toBe(200);
    await expect(page.locator("[data-task-pane-viewer]")).toBeVisible();
    await page.reload();
    await expect(resume).toBeVisible();
    await expect(save).toHaveCount(0);
    await resume.click();
    await expect(first).toContainText("First personal position");
    await expect(tools.getByRole("button", { name: removeName })).toHaveCount(0);
    expect((await api(server.baseURL, membership + "/disable", { method: "POST", jar, json: {} })).status).toBe(200);
    await expect(first).toHaveCount(0);
    await expect(resume).toBeHidden();
    expect((await api(server.baseURL, membership + "/enable", { method: "POST", jar, json: {} })).status).toBe(200);
    await open(page, MEMBER_EMAIL, USER_PASSWORD);
    await expect(first).toContainText("Entry 64");
    await resume.click();
    await expect(first).toContainText("First personal position");
    await expect(save).toHaveCount(0);
  } finally { await server.close(); }
});

test("bookmark alone supports an ambiguous update, retry, editing, return and removal", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: false, summary: false, bookmark: true } });
  try {
    const { jar, path, post, open } = await setup(server);
    const id = await post("Original");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const tools = page.locator("[data-timeline-bookmark]");
    const updates: string[] = [];
    await page.route("**/timeline/bookmark?*", async route => {
      if (route.request().method() === "PUT") {
        updates.push(route.request().postData()!);
        if (updates.length === 1) {
          expect((await route.fetch()).status()).toBe(200);
          return route.abort();
        }
      }
      await route.continue();
    });
    await page.getByRole("button", { name: saveName }).first().click();
    await tools.getByRole("button", { name: /Check update|保存結果を確認/ }).click();
    await expect(tools).toContainText(/Saved|保存しました/);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toBe(updates[1]);
    await api(server.baseURL, path + "/comments/" + id, {
      method: "PATCH", jar, json: { expectedVersion: 1, body: "Edited message" },
    });
    await page.reload();
    await tools.getByRole("button", { name: resumeName }).click();
    await expect(tools).toContainText(/Edited since|編集されました/);
    await expect(page.locator("timeline-kit [part~=comment]").first()).toContainText("Edited message");
    await page.locator("[data-timeline-restore]").click();
    await tools.getByRole("button", { name: removeName }).click();
    await expect(tools).toContainText(/Removed|解除しました/);
    await tools.getByRole("button", { name: resumeName }).click();
    await expect(tools).toContainText(/No bookmark|しおりはありません/);
    await expect(page.locator("[data-timeline-recent]")).toBeHidden();
  } finally { await server.close(); }
});

test("bookmark rejects a changed access version and clears the host and draft", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: false, summary: false, bookmark: true } });
  try {
    const { open, post } = await setup(server);
    await post("Unshared");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.locator("[data-comment-mode=markdown]").click();
    await page.locator("timeline-kit textarea").fill("Private");
    await page.route("**/timeline/bookmark?*", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), accessVersion: "changed" } });
    });
    await page.getByRole("button", { name: resumeName }).click();
    await expect(page.locator("timeline-kit [part~=comment], timeline-kit textarea")).toHaveCount(0);
    await expect(page.locator("[data-timeline-bookmark]")).toBeHidden();
  } finally { await server.close(); }
});

test("mixed v0.4 and v0.5 clients keep history and posting without any bookmark traffic", async ({ page }) => {
  const webDistDir = process.env.PROOD_TIMELINE_M4_WEB;
  test.skip(!webDistDir, "Requires the other prebuilt client");
  if (!webDistDir) return;
  const timelineHistory = { newer: true, summary: true, navigation: true, bookmark: true };
  const server = await startE2EServer({ webDistDir, timelineHistory });
  try {
    const { post, open } = await setup(server);
    await post("Mixed timeline");
    const calls: string[] = [];
    page.on("request", r => {
      if (/timeline\/bookmark|\/(navigation|bookmark)-.*\.js/.test(r.url())) calls.push(r.url());
    });
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const kit = page.locator("aside[data-task-pane] timeline-kit");
    await expect(kit.locator("[part~=comment]")).toContainText("Mixed timeline");
    await expect(page.getByRole("button", { name: resumeName })).toHaveCount(0);
    await expect(kit.getByRole("button", { name: saveName })).toHaveCount(0);
    await page.locator("[data-timeline-recent]").click();
    await page.getByRole("button", { name: /^(Comments|コメント) 1$/ }).click();
    await page.locator("[data-timeline-restore]").click();
    await kit.locator("textarea").fill("Works across versions");
    await kit.locator("[part~=submit-button]").click();
    await expect(kit.getByText("Works across versions", { exact: true })).toBeVisible();
    expect(calls).toEqual([]);
  } finally { await server.close(); }
});

test("stopping bookmark support leaves draft, navigation and posting available", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true, navigation: true, bookmark: true } });
  try {
    const { post, open } = await setup(server);
    await post("Visible");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.locator("[data-comment-mode=markdown]").click();
    const input = page.locator("timeline-kit textarea");
    await input.fill("Still here");
    await page.route("**/timeline/bookmark?*", r => r.fulfill({ status: 501, json: { code: "UNSUPPORTED" } }));
    await page.getByRole("button", { name: resumeName }).click();
    await expect(page.locator("[data-timeline-bookmark]")).toBeHidden();
    await expect(page.getByRole("button", { name: saveName })).toHaveCount(0);
    await expect(page.locator("[data-timeline-recent]")).toBeVisible();
    await expect(input).toHaveValue("Still here");
    await expect(page.locator("timeline-kit [part~=submit-button]")).toBeEnabled();
  } finally { await server.close(); }
});

test("bookmark replacement in another tab wins over a stale clear", async ({ page, context }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: false, navigation: true, bookmark: true } });
  try {
    const { open, post } = await setup(server);
    await post("Older target");
    await post("New target");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const tools = page.locator("[data-timeline-bookmark]");
    await page.getByRole("button", { name: saveName }).last().click();
    await expect(tools).toContainText(/Saved|保存しました/);
    const other = await context.newPage();
    await other.goto(page.url());
    other.once("dialog", dialog => dialog.accept());
    await other.getByRole("button", { name: saveName }).first().click();
    await expect(other.locator("[data-timeline-bookmark]")).toContainText(/Saved|保存しました/);
    await tools.getByRole("button", { name: removeName }).click();
    await expect(tools).toContainText(/Bookmark changed|しおりが変更/);
    await tools.getByRole("button", { name: resumeName }).click();
    await expect(tools).toContainText(/Resumed|再開しました/);
    const focused = page.locator("timeline-kit [part~=entry]:focus");
    await expect(focused).toContainText("New target");
    await other.close();
  } finally { await server.close(); }
});

test("a deleted bookmark target is redacted before resume", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: false, summary: false, bookmark: true } });
  try {
    const { open, jar, path, post } = await setup(server);
    const id = await post("Removed original");
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const tools = page.locator("[data-timeline-bookmark]");
    await page.getByRole("button", { name: saveName }).first().click();
    await expect(tools).toContainText(/Saved|保存しました/);
    expect((await api(server.baseURL, path + "/comments/" + id, {
      method: "DELETE", jar, json: { expectedVersion: 1 },
    })).status).toBe(200);
    await page.reload();
    const anchors: string[] = [];
    page.on("request", req => { if (req.url().includes("anchorId=")) anchors.push(req.url()); });
    const read = page.waitForResponse("**/timeline/bookmark?*");
    await tools.getByRole("button", { name: resumeName }).click();
    await expect(tools).toContainText(/No bookmark|しおりはありません/);
    expect(await (await read).text()).not.toContain(id);
    await expect(page.locator("timeline-kit")).not.toContainText("Removed original");
    expect(anchors).toEqual([]);
  } finally { await server.close(); }
});

test("a failed return without the navigation helper keeps activity until retry commits", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
  try {
    const { open, post } = await setup(server);
    await post("First");
    await post("Last");
    const modules: string[] = [];
    page.on("request", request => {
      if (/\/(navigation|bookmark)-.*\.js/.test(request.url())) modules.push(request.url());
    });
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const pane = page.locator("aside[data-task-pane]");
    const back = pane.locator("[data-timeline-restore]");
    const bucket = pane.getByRole("button", { name: /^(Comments|コメント) 2$/ });
    await pane.locator("[data-timeline-recent]").click();
    await bucket.press("Enter");
    await expect(back).toBeVisible();
    await page.route("**/timeline?*anchorId=*", route => route.abort(), { times: 1 });
    await back.press("Enter");
    const failure = pane.getByText(/Could not restore the previous view|元の表示に戻れません/);
    await expect(failure).toBeVisible();
    await expect(pane.locator("[data-discussion=activity]")).toHaveAttribute("aria-pressed", "true");
    await expect(back).toBeFocused();
    await back.press("Enter");
    await expect(back).toBeHidden();
    await expect(pane.locator("[data-discussion=comments]")).toHaveAttribute("aria-pressed", "true");
    await expect(bucket).toBeFocused();
    await expect(failure).toBeHidden({ timeout: 2000 });
    expect(modules).toEqual([]);
  } finally { await server.close(); }
});

for (const navigation of [false, true]) {
  test("history restores the visible row offset and Return to latest exposes the newest comment; helper=" + navigation, async ({ page }) => {
    const server = await startE2EServer({ timelineHistory: { newer: true, summary: true, navigation } });
    try {
      const { open, post } = await setup(server);
      for (let i = 0; i < 55; i++) await post("Position " + i);
      await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
      const timeline = page.locator("aside[data-task-pane] timeline-kit");
      const comments = timeline.locator("[part~=comment]");
      const recent = page.locator("[data-timeline-recent]");
      await recent.click();
      const bucket = page.getByRole("button", { name: /^(Comments|コメント) 55$/ });
      await timeline.locator("[data-comment-mode=markdown]").click();
      const draft = timeline.locator("textarea");
      await draft.fill("復帰後も編集中");
      await draft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(3, 6));
      await bucket.focus();
      const origin = comments.getByText("Position 47", { exact: true });
      await origin.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
      const top = () => origin.evaluate(el => el.getBoundingClientRect().top);
      const before = await top();
      const reads: string[] = [];
      page.on("request", req => {
        if (req.url().includes("/timeline?")) reads.push(new URL(req.url()).searchParams.get("anchorId") ?? "");
      });
      await page.keyboard.press("Enter");
      await expect(comments.first()).toContainText("Position 0");
      await expect(page.locator("[data-discussion=activity]")).toHaveAttribute("aria-pressed", "true");
      await page.locator("[data-timeline-restore]").press("Enter");
      await expect(bucket).toBeFocused();
      await expect(page.locator("[data-discussion=comments]")).toHaveAttribute("aria-pressed", "true");
      // Sample beyond the SDK's next-frame alignment, not just the first matching layout.
      const frames = await origin.evaluate(async el => {
        const samples: number[] = [];
        for (let i = 0; i < 6; i++) {
          await new Promise(requestAnimationFrame);
          samples.push(el.getBoundingClientRect().top);
        }
        return samples;
      });
      console.log("TKRESTORE", JSON.stringify({ navigation, before, frames, reads: reads.length }));
      expect(reads).toHaveLength(2);
      expect(reads.every(Boolean)).toBe(true);
      expect(Math.max(...frames.map(pos => Math.abs(pos - before)))).toBeLessThanOrEqual(1);
      expect(Math.max(...frames) - Math.min(...frames)).toBeLessThanOrEqual(1);
      await expect(bucket).toBeFocused();
      await expect(draft).toHaveValue("復帰後も編集中");
      expect(await draft.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([3, 6]);
      await expect(origin).toBeInViewport();
      await bucket.click();
      await expect(comments.first()).toContainText("Position 0");
      await timeline.getByRole("button", { name: /Return to latest|最新を表示/ }).press("Enter");
      const latest = comments.getByText("Position 54", { exact: true });
      await expect(latest).toBeInViewport({ ratio: 1 });
      await expect.poll(() => latest.evaluate(el => {
        const r = el.getBoundingClientRect();
        const hit = (el.getRootNode() as ShadowRoot).elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !!hit && el.contains(hit);
      })).toBe(true);
    } finally { await server.close(); }
  });

  test("return alignment respects a scroll before the next frame and input during a delayed return; helper=" + navigation, async ({ page }) => {
    const server = await startE2EServer({ timelineHistory: { newer: true, summary: true, navigation } });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const { open, post } = await setup(server);
      for (let i = 0; i < 55; i++) await post("History " + i);
      await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
      const pane = page.locator("aside[data-task-pane]");
      const timeline = pane.locator("timeline-kit");
      await timeline.locator("[data-comment-mode=markdown]").click();
      const field = timeline.locator("textarea");
      await pane.locator("[data-timeline-recent]").click();
      const bucket = pane.getByRole("button", { name: /^(Comments|コメント) 55$/ });
      const back = pane.locator("[data-timeline-restore]");
      const jump = async () => {
        await bucket.press("Enter");
        await expect(timeline.locator("[part~=comment]").first()).toContainText("History 0");
        await expect(back).toBeVisible();
      };
      await jump();
      // A wheel event from the test runner could arrive after the alignment
      // frame. Scroll the real pane in the microtask that observes Back hiding.
      const positions = await back.evaluate((button: HTMLButtonElement) => new Promise<number[]>(resolve => {
        const pane = button.closest("aside")!;
        const observer = new MutationObserver(() => {
          if (!button.hidden) return;
          observer.disconnect();
          const start = pane.scrollTop;
          pane.scrollBy({ top: 160, behavior: "instant" });
          const samples = [start, pane.scrollTop];
          const sample = () => {
            samples.push(pane.scrollTop);
            if (samples.length < 8) requestAnimationFrame(sample);
            else resolve(samples);
          };
          requestAnimationFrame(sample);
        });
        observer.observe(button, { attributes: true, attributeFilter: ["hidden"] });
        button.focus();
        button.click();
      }));
      expect(positions[1]! - positions[0]!).toBeGreaterThan(100);
      expect(positions.slice(2)).toEqual(Array(6).fill(positions[1]));
      await expect(bucket).toBeFocused();

      await jump();
      const anchor = "**/timeline?*anchorId=*";
      await page.route(anchor, async route => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response });
      }, { times: 1 });
      const pending = page.waitForRequest(anchor);
      await back.press("Enter");
      await pending;
      await field.fill("下書き");
      await field.dispatchEvent("compositionstart", { data: "" });
      await field.evaluate((el: HTMLTextAreaElement) => {
        el.setRangeText("変換中", 3, 3, "select");
        el.dispatchEvent(new InputEvent("input", {
          data: "変換中", inputType: "insertCompositionText", isComposing: true, bubbles: true,
        }));
      });
      release();
      await expect(back).toBeHidden();
      await expect(pane.locator("[data-discussion=comments]")).toHaveAttribute("aria-pressed", "true");
      await field.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("下書き変換中");
      expect(await field.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([3, 6]);
      await field.dispatchEvent("compositionend", { data: "変換中" });
    } finally { release(); await server.close(); }
  });
}
