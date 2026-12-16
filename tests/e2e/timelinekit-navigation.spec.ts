import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, TaskCommentResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, USER_PASSWORD, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, inviteUser, startE2EServer, type E2EServer,
} from "./helpers.js";

if (process.env.PROOD_TIMELINE_CHROME === "1") test.use({ channel: "chrome" });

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
      headers: { origin: server.baseURL }, data: { email, password },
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
    expect((await api(server.baseURL, membership, { method: "PATCH", jar, json: { role: "viewer" } })).status).toBe(200);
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

test("keyboard navigation to the first activity preserves the comment selection on a narrow screen", async ({ page }) => {
  const server = await startE2EServer({ timelineHistory: { newer: true, summary: true } });
  try {
    const { post, open } = await setup(server);
    await post("First comment");
    await post("Current comment");
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const timeline = page.locator("aside[data-task-pane] timeline-kit");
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
