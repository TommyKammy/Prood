import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, TaskCommentResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, USER_PASSWORD, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, inviteUser, startE2EServer, type E2EServer,
} from "./helpers.js";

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
