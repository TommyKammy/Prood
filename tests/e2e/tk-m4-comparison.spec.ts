import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import type { MeResponse, MyTasksResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
} from "./helpers.js";

async function login(page: Page, url: string) {
  const response = await page.request.post(url + "/api/auth/sign-in/email", {
    headers: { origin: url },
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(response.ok()).toBe(true);
}

async function setup(server: Awaited<ReturnType<typeof startE2EServer>>) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "studio");
  const project = await createProject(server, jar, ws.id, "Launch");
  const wsUrl = "/api/v1/workspaces/" + ws.id;
  const today = (await api<MyTasksResponse>(server.baseURL, wsUrl + "/my-tasks", { jar })).data
    .asOfDate;
  const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id;
  return { jar, ws, project, url, me, today };
}

// Opt-in: requires local Chrome and an isolated database created by startE2EServer.
test.skip(
  process.env.PROOD_TIMELINE_BENCH !== "1",
  "Set PROOD_TIMELINE_BENCH=1 for local measurements",
);
test.use({ channel: "chrome" });
test("TimelineKit distribution comparison", async ({ page, browser }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, url } = await setup(server);
    const task = await createTask(server, jar, project.id, { title: "Comparison" });
    for (let i = 0; i < 65; i++)
      await api(server.baseURL, "/api/v1/tasks/" + task.id + "/comments", {
        method: "POST",
        jar,
        json: { body: i === 0 ? "lavender target" : "ordinary " + i },
      });
    await login(page, server.baseURL);
    for (let trial = 0; trial < 4; trial++) {
      const scripts: string[] = [],
        reads: string[] = [];
      const record = (req: import("@playwright/test").Request) => {
        if (req.resourceType() === "script") scripts.push(new URL(req.url()).pathname);
        if (req.url().includes("/timeline?"))
          reads.push(
            req.url().includes("cursor=")
              ? "page"
              : req.url().includes("anchorId=")
                ? "anchor"
                : "initial",
          );
      };
      page.on("request", record);
      await page.goto(url + "&view=list");
      await expect(page.locator("[data-task-row=" + task.id + "]").first()).toBeVisible();
      const initial = scripts.length;
      await page.keyboard.press("Control+k");
      await page.fill("[data-search-input]", "lavender");
      const result = page.locator("[data-detail-match=comment] button").first();
      await result.waitFor();
      const search = scripts.length;
      const time = Date.now();
      await result.click();
      await expect(page.locator("[data-search-hit=comment]")).toContainText("lavender target");
      const ms = Date.now() - time;
      const gzip = [initial, search, scripts.length].map((count) =>
        [...new Set(scripts.slice(0, count))].reduce((total, path) => {
          if (!/^\/(assets|chunks)\/[\w-]+\.js$/.test(path)) throw Error("Unexpected browser script");
          return total + gzipSync(readFileSync("apps/web/dist" + path)).length;
        }, 0),
      );
      console.log(
        "TKMEASURE",
        JSON.stringify({
          version: browser.version(),
          trial,
          ms,
          reads,
          scripts,
          initial,
          search,
          gzip,
        }),
      );
      page.off("request", record);
    }
  } finally {
    await server.close();
  }
});
test("indexed timeline length and focus", async ({ page, browser }) => {
  const server = await startE2EServer();
  try {
    const { jar, project, url, ws, me } = await setup(server);
    await login(page, server.baseURL);
    for (const size of [1000, 100000]) {
      const task = await createTask(server, jar, project.id, { title: "History " + size });
      const id = (i: number) => "cmt_" + size + "_" + String(i).padStart(6, "0");
      await server.db.kysely.transaction().execute(async (trx) => {
        for (let start = 0; start < size; start += 500) {
          await trx
            .insertInto("task_comments")
            .values(
              Array.from({ length: 500 }, (_, offset) => {
                const i = start + offset;
                const time = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
                return {
                  id: id(i),
                  task_id: task.id,
                  workspace_id: ws.id,
                  author_user_id: me,
                  body: "Message " + i,
                  mentioned_user_ids_json: "[]",
                  version: 1,
                  created_at: time,
                  updated_at: time,
                  deleted_at: null,
                };
              }),
            )
            .execute();
        }
      });
      const anchors = [size - 1, size / 2, 0].map(id);
      const counts = [];
      for (const anchorId of [undefined, ...anchors]) {
        const result = await server.db.uow.run((repo) =>
          repo.taskTimeline.readWindow({
            taskId: task.id,
            workspaceId: ws.id,
            limit: 51,
            eventTypes: ["comment.created"],
            ...(anchorId && { anchorId }),
          }),
        );
        counts.push([result.comments.length, result.events.length]);
      }
      await page.goto(url + "&view=list");
      await page
        .locator("[data-task-row=" + task.id + "] [data-list-open-task]")
        .first()
        .click();
      const el = page.locator("aside[data-task-pane] timeline-kit");
      await el.locator("[part~=comment]").first().waitFor({ timeout: 15000 });
      let reads = 0;
      page.on("request", (req) => {
        if (req.url().includes("/" + task.id + "/timeline?")) reads++;
      });
      expect(counts).toEqual([
        [51, 0],
        [51, 0],
        [51, 0],
        [1, 0],
      ]);
      const runs: { index: number; ms: number; reads: number }[] = [];
      for (let i = 0; i < 31; i++) {
        for (const [index, entryId] of anchors.entries()) {
          const before = reads;
          const ms = await el.evaluate(async (node, entryId) => {
            const timeline = node as HTMLElement & {
              revealEntry(t: { entryId: string }): Promise<{ status: string }>;
              findVisibleEntry(id: string): HTMLElement | null;
            };
            const t = performance.now();
            const r = await timeline.revealEntry({ entryId });
            if (r.status !== "shown" || !timeline.findVisibleEntry(entryId)?.matches(":focus"))
              throw Error(r.status + " " + entryId);
            return performance.now() - t;
          }, entryId);
          if (i) runs.push({ index, ms, reads: reads - before });
          if (index === 2) {
            await el.evaluate((node) => (node as HTMLElement & { refresh(): void }).refresh());
            await expect(el.locator("[part~=comment]").first()).toContainText("Message " + (size - 1));
          }
        }
      }
      console.log(
        "M4BENCH",
        JSON.stringify({
          size,
          counts,
          version: browser.version(),
          results: anchors.map((_, idx) => {
            const samples = runs.filter((r) => r.index === idx).sort((a, b) => a.ms - b.ms);
            expect(samples.map((r) => r.reads)).toEqual(Array(30).fill(idx === 0 ? 0 : 1));
            return { p95: samples[28]!.ms, requests: samples.reduce((a, b) => a + b.reads, 0) };
          }),
        }),
      );
    }
  } finally {
    await server.close();
  }
});
