import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { brotliCompressSync, gzipSync } from "node:zlib";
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
const historyEnabled = process.env.PROOD_TIMELINE_HISTORY === "1";
const bookmark = process.env.PROOD_TIMELINE_BOOKMARK === "1";
const navigation = process.env.PROOD_TIMELINE_NAVIGATION === "1";
const timelineHistory = { newer: historyEnabled, summary: historyEnabled, navigation, bookmark };
const brotli = new Map<string, number>();

// Measure a host-bound return separately from direct SDK moves. CDP counters
// cover the restore request, mode switch and next-frame scroll alignment.
async function measureReturn(page: Page, size: number, reads: () => number) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const counters = async () => Object.fromEntries(
    (await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]),
  );
  const bucket = page.getByRole("button", { name: new RegExp("^(Comments|コメント) " + size + "$") });
  const back = page.locator("[data-timeline-restore]");
  const samples: { dom: number; rendered: number; layouts: number; layoutMs: number; styleMs: number }[] = [];
  try {
    for (let i = 0; i < 35; i++) {
      await bucket.evaluate((button: HTMLButtonElement) => { button.focus(); button.click(); });
      await back.waitFor();
      const before = reads();
      const start = await counters();
      const timing = await back.evaluate(async (button: HTMLButtonElement) => {
        const t = performance.now();
        const dom = await new Promise<number>(resolve => {
          const observer = new MutationObserver(() => {
            if (!button.hidden) return;
            observer.disconnect();
            resolve(performance.now() - t);
          });
          observer.observe(button, { attributes: true, attributeFilter: ["hidden"] });
          button.click();
        });
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        return { dom, rendered: performance.now() - t };
      });
      const end = await counters();
      expect(reads() - before).toBe(1);
      await expect(bucket).toBeFocused();
      if (i >= 5) samples.push({
        ...timing,
        layouts: end.LayoutCount! - start.LayoutCount!,
        layoutMs: 1000 * (end.LayoutDuration! - start.LayoutDuration!),
        styleMs: 1000 * (end.RecalcStyleDuration! - start.RecalcStyleDuration!),
      });
    }
    const p95 = (key: keyof (typeof samples)[number]) =>
      samples.map(row => row[key]).sort((a, b) => a - b)[28]!;
    console.log("TKRETURN", JSON.stringify({
      size, dom: p95("dom"), rendered: p95("rendered"), layouts: p95("layouts"),
      layoutMs: p95("layoutMs"), styleMs: p95("styleMs"), requests: samples.length,
    }));
  } finally { await cdp.detach(); }
}

test("TimelineKit distribution comparison", async ({ browser }) => {
  const server = await startE2EServer({ timelineHistory });
  try {
    const { jar, project, url } = await setup(server);
    const task = await createTask(server, jar, project.id, { title: "Comparison" });
    for (let i = 0; i < 65; i++)
      await api(server.baseURL, "/api/v1/tasks/" + task.id + "/comments", {
        method: "POST",
        jar,
        json: { body: i === 0 ? "lavender target" : "ordinary " + i },
      });
    for (let trial = 0; trial < 4; trial++) {
      const requests: string[] = [];
      const reads: string[] = [];
      const hashes: Record<string, string> = {};
      const capture = (page: Page, assets = requests, calls = reads) => {
        const received: import("@playwright/test").Response[] = [];
        page.on("response", response => {
          if (["script", "stylesheet"].includes(response.request().resourceType())) received.push(response);
        });
        page.on("request", req => {
          if (["script", "stylesheet"].includes(req.resourceType())) assets.push(new URL(req.url()).pathname);
          if (req.url().includes("/timeline")) calls.push(new URL(req.url()).pathname.split("/").at(-1)!);
        });
        return async () => {
          expect(received).toHaveLength(assets.length);
          const hash = (body: Buffer) => createHash("sha256").update(body).digest("hex");
          for (const response of received) {
            const path = new URL(response.url()).pathname;
            expect(path).toMatch(/^\/(assets|chunks)\/[\w-]+\.(js|css)$/);
            hashes[path] = hash(await response.body());
            expect(hashes[path], path).toBe(hash(readFileSync("apps/web/dist" + path)));
          }
        };
      };
      const snapshot = (paths = requests) => {
        const result = { brotli: 0, js: 0, css: 0, jsGzip: 0, cssGzip: 0, requests: paths.length };
        for (const path of new Set(paths)) {
          if (!/^\/(assets|chunks)\/[\w-]+\.(js|css)$/.test(path)) throw Error("Unexpected asset " + path);
          const bytes = readFileSync("apps/web/dist" + path);
          if (!brotli.has(path)) brotli.set(path, brotliCompressSync(bytes).length);
          result.brotli += brotli.get(path)!;
          const css = path.endsWith(".css");
          result[css ? "css" : "js"] += bytes.length;
          result[css ? "cssGzip" : "jsGzip"] += gzipSync(bytes).length;
        }
        return result;
      };
      const anonymous = await browser.newPage();
      const verifyShell = capture(anonymous);
      await anonymous.goto(server.baseURL);
      await anonymous.locator("form input[type=password]").first().waitFor();
      const shell = snapshot();
      // The anonymous page has its own request list, cleared before login.
      expect(requests.some(path => path.includes("/history-"))).toBe(false);
      expect(reads).not.toContain("summary");
      expect(requests.some(path => /\/(bookmark|navigation)-/.test(path))).toBe(false);
      expect(reads).not.toContain("bookmark");
      await verifyShell();
      await anonymous.close();
      requests.length = 0;
      const page = await browser.newPage();
      const verifyPage = capture(page);
      await login(page, server.baseURL);
      await page.goto(url + "&view=list");
      await expect(page.locator("[data-task-row=" + task.id + "]").first()).toBeVisible();
      const list = snapshot();
      await page.keyboard.press("Control+k");
      await page.fill("[data-search-input]", "lavender");
      const result = page.locator("[data-detail-match=comment] button").first();
      await result.waitFor();
      const search = snapshot();
      expect(requests.some(path => /\/(history|bookmark|navigation)-/.test(path))).toBe(false);
      const time = Date.now();
      await result.click();
      await expect(page.locator("[data-search-hit=comment]")).toContainText("lavender target");
      const ms = Date.now() - time;
      const comments = snapshot();
      expect(reads).not.toContain("summary");
      expect(requests.some(path => path.includes("/history-"))).toBe(false);
      if (historyEnabled) {
        await page.locator("[data-timeline-recent]").click();
        await page.getByRole("button", { name: /^(Comments|コメント) 65$/ }).waitFor();
        expect(reads.filter(read => read === "summary")).toHaveLength(1);
      }
      const expanded = snapshot();
      expect(expanded.jsGzip - comments.jsGzip).toBeLessThanOrEqual(4096);
      expect(reads).not.toContain("bookmark");
      expect(requests.some(path => path.includes("/bookmark-"))).toBe(false);
      const kit = page.locator("aside[data-task-pane] timeline-kit");
      const tools = page.locator("[data-timeline-bookmark]");
      let coldResume;
      if (bookmark) {
        await kit.getByRole("button", { name: /Bookmark here|ここにしおり/ }).first().click();
        await expect(tools).toContainText(/Saved|保存しました/);
        // Search already imported navigation. Measure a first resume without
        // search or history on a new page, counting shared chunks only once.
        const cold = await browser.newPage();
        const assets: string[] = [], calls: string[] = [];
        const verifyCold = capture(cold, assets, calls);
        await login(cold, server.baseURL);
        await cold.goto(url + "&view=list");
        await cold.locator("[data-task-row=" + task.id + "] [data-list-open-task]").first().click();
        const bar = cold.locator("[data-timeline-bookmark]");
        const resume = bar.getByRole("button", { name: /Resume bookmark|しおりから再開/ });
        await expect(resume).toBeVisible();
        expect(assets.some(path => /\/(history|bookmark|navigation)-/.test(path))).toBe(false);
        expect(calls).not.toContain("summary");
        expect(calls).not.toContain("bookmark");
        const before = new Set(assets);
        await resume.click();
        await expect(bar).toContainText(/Resumed|再開しました/);
        expect(calls.filter(call => call === "bookmark")).toHaveLength(1);
        coldResume = snapshot(assets.filter(path => !before.has(path)));
        expect(coldResume.jsGzip).toBeGreaterThan(0);
        expect(coldResume.jsGzip).toBeLessThanOrEqual(4096);
        await verifyCold();
        await cold.close();
        await tools.getByRole("button", { name: /Resume bookmark|しおりから再開/ }).click();
        await expect(tools).toContainText(/Resumed|再開しました/);
        await tools.getByRole("button", { name: /Remove bookmark|しおりを外す/ }).click();
        await expect(tools).toContainText(/Removed|解除しました/);
        expect(reads.filter(read => read === "bookmark")).toHaveLength(4);
      } else await expect(tools).toBeHidden();
      const personal = snapshot();
      await verifyPage();
      expect(personal.jsGzip - expanded.jsGzip).toBeLessThanOrEqual(4096);
      console.log("TKMEASURE", JSON.stringify({
        version: browser.version(), trial, ms, reads, shell, list, search, comments, expanded, personal, coldResume, hashes,
      }));
      await page.close();
    }
  } finally {
    await server.close();
  }
});
test("indexed timeline length and focus", async ({ page, browser }) => {
  const server = await startE2EServer({ timelineHistory });
  try {
    const { jar, project, url, ws, me } = await setup(server);
    await login(page, server.baseURL);
    for (const size of [1000, 100000]) {
      const task = await createTask(server, jar, project.id, { title: "History " + size });
      const id = (i: number) => "cmt_" + size + "_" + String(i).padStart(6, "0");
      const startMs = Date.now() - (size + 1) * 500;
      await server.db.kysely.transaction().execute(async (trx) => {
        for (let start = 0; start < size; start += 500) {
          await trx
            .insertInto("task_comments")
            .values(
              Array.from({ length: 500 }, (_, offset) => {
                const i = start + offset;
                const time = new Date(startMs + i * 500).toISOString();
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
      const plans: unknown[] = [];
      if (historyEnabled) {
        const comments = server.db.kysely.selectFrom("task_comments")
          .where("task_id", "=", task.id).where("workspace_id", "=", ws.id)
          .where("deleted_at", "is", null);
        const boundary = new Date(startMs + size * 250).toISOString();
        const newer = comments.selectAll()
          .where(eb => eb(eb.refTuple("created_at", "id"), ">=", eb.tuple(boundary, id(size / 2))))
          .orderBy("deleted_at").orderBy("created_at").orderBy("id").limit(51);
        const recent = comments.where("created_at", ">=", new Date(Date.now() - 86400000).toISOString())
          .where("created_at", "<", new Date().toISOString());
        const explain = server.driver === "sqlite" ? "EXPLAIN QUERY PLAN " : "EXPLAIN (ANALYZE, BUFFERS) ";
        const older = server.db.kysely.selectFrom("task_comments").selectAll()
          .where("task_id", "=", task.id)
          .where(eb => eb(eb.refTuple("created_at", "id"), "<=", eb.tuple(boundary, id(size / 2))))
          .orderBy("created_at", "desc").orderBy("id", "desc").limit(51);
        for (const query of [
          newer.compile(),
          recent.select(eb => eb.fn.countAll().as("total")).compile(),
          recent.select("id").orderBy("deleted_at").orderBy("created_at").orderBy("id").limit(1).compile(),
          server.db.kysely.selectFrom(older.as("page")).where("workspace_id", "=", ws.id).selectAll().compile(),
        ]) {
          const result = await server.db.kysely.executeQuery({ ...query, sql: explain + query.sql });
          plans.push(result.rows);
        }
        expect(await newer.execute()).toHaveLength(51);
      }
      const startup = Date.now();
      await page.goto(url + "&view=list");
      await page
        .locator("[data-task-row=" + task.id + "] [data-list-open-task]")
        .first()
        .click();
      const el = page.locator("aside[data-task-pane] timeline-kit");
      await el.locator("[part~=comment]").first().waitFor({ timeout: 15000 });
      const startupMs = Date.now() - startup;
      if (historyEnabled) {
        await page.locator("[data-timeline-recent]").click();
        await page.getByRole("button", { name: new RegExp("^(Comments|コメント) " + size + "$") }).waitFor();
      }
      let reads = 0;
      page.on("request", (req) => {
        if (req.url().includes("/" + task.id + "/timeline")) reads++;
      });
      expect(counts).toEqual([
        [51, 0],
        [51, 0],
        [51, 0],
        [1, 0],
      ]);
      const runs: { index: number; ms: number; reads: number }[] = [];
      for (let i = 0; i < 35; i++) {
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
          if (i >= 5) runs.push({ index, ms, reads: reads - before });
          if (historyEnabled && index > 0) {
            const count = reads;
            const duration = await el.evaluate(async node => {
              const t = performance.now();
              const result = await (node as HTMLElement & { showNewer(): Promise<{status: string}> }).showNewer();
              if (result.status !== "shown") throw Error("newer: " + result.status);
              return performance.now() - t;
            });
            if (i >= 5) runs.push({ index: index + 2, ms: duration, reads: reads - count });
          }
          if (index === 2) {
            await el.evaluate((node) => (node as HTMLElement & { refresh(): void }).refresh());
            await expect(el.locator("[part~=comment]").first()).toContainText("Message " + (size - 1));
          }
        }
      }
      if (historyEnabled) {
        const panel = page.locator("[data-timeline-summary]");
        for (const [period, index] of [[0, 5], [1, 6]] as const) {
          for (let i = 0; i < 35; i++) {
            const before = reads;
            const ms = await panel.evaluate((node, { total, period }) => new Promise<number>(resolve => {
              const t = performance.now();
              const observer = new MutationObserver(() => {
                if (!Array.from(node.querySelectorAll("button")).some(b => b.textContent?.endsWith(" " + total))) return;
                observer.disconnect();
                resolve(performance.now() - t);
              });
              observer.observe(node, { childList: true, subtree: true });
              node.querySelectorAll("button")[period]!.click();
            }), { total: size, period });
            if (i >= 5) runs.push({ index, ms, reads: reads - before });
          }
        }
        for (let i = 0; i < 35; i++) {
          const before = reads;
          const ms = await el.evaluate(async (node, entryId) => {
            const t = performance.now();
            const timeline = node as HTMLElement & {
              revealEntry(t: {entryId: string}, opts: {clearFilter: true; revalidate: true}): Promise<{status: string}>;
            };
            const result = await timeline.revealEntry({ entryId }, { clearFilter: true, revalidate: true });
            if (result.status !== "shown") throw Error(result.status);
            return performance.now() - t;
          }, id(0));
          if (i >= 5) runs.push({ index: 7, ms, reads: reads - before });
        }
      }
      if (bookmark) {
        const endpoint = "/api/v1/tasks/" + task.id + "/timeline/bookmark?workspaceId=" + ws.id;
        const key = { workspaceId: ws.id, taskId: task.id, userId: me };
        const tools = page.locator("[data-timeline-bookmark]");
        const p95 = (samples: number[]) => samples.slice(5).sort((a, b) => a - b)[28]!;
        const metrics = [];
        for (const entryId of anchors) {
          const write: number[] = [], clear: number[] = [], resume: number[] = [];
          const lookups: number[] = [], originals: number[] = [], rendered: number[] = [];
          for (let i = 0; i < 35; i++) {
            const previous = await server.db.uow.run(repo => repo.taskTimeline.readBookmark(key));
            const commit = async (remove: boolean) => {
              const start = performance.now();
              const ok = await server.db.uow.run(repo => repo.taskTimeline.writeBookmark(key, {
                operationId: crypto.randomUUID(),
                revision: (previous?.revision ?? 0) + (remove ? 2 : 1),
                commentId: remove ? null : entryId, projectionVersion: remove ? null : 1,
              }));
              (remove ? clear : write).push(performance.now() - start);
              expect(ok).toBe(true);
            };
            await commit(false);
            const before = reads;
            const sample = await tools.evaluate(async (node, endpoint) => {
              performance.clearResourceTimings();
              const t = performance.now();
              const elapsed = await new Promise<number>(resolve => {
                const observer = new MutationObserver(() => {
                  if (!/Resumed|再開しました/.test(node.textContent ?? "")) return;
                  observer.disconnect();
                  resolve(performance.now() - t);
                });
                observer.observe(node, { childList: true, subtree: true });
                node.querySelector("button:not([hidden])")!.dispatchEvent(new MouseEvent("click"));
              });
              // Allow a paint opportunity after the resume status and destination are in the DOM.
              await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
              const painted = performance.now() - t;
              const requests = performance.getEntriesByType("resource")
                .filter(r => r.name.includes("/timeline"));
              return { elapsed, painted, lookup: requests.find(r => r.name.endsWith(endpoint))?.duration,
                original: requests.find(r => r.name.includes("anchorId="))?.duration };
            }, endpoint);
            expect(reads - before).toBe(2);
            expect(sample.lookup).toBeDefined();
            expect(sample.original).toBeDefined();
            resume.push(sample.elapsed);
            rendered.push(sample.painted);
            lookups.push(sample.lookup!);
            originals.push(sample.original!);
            await commit(true);
          }
          metrics.push({ write: p95(write), clear: p95(clear), resume: p95(resume),
            lookup: p95(lookups), original: p95(originals), rendered: p95(rendered) });
        }
        const query = server.db.kysely.selectFrom("task_timeline_bookmarks").selectAll()
          .where("workspace_id", "=", ws.id).where("task_id", "=", task.id).where("user_id", "=", me).compile();
        const explain = server.driver === "sqlite" ? "EXPLAIN QUERY PLAN " : "EXPLAIN (ANALYZE, BUFFERS) ";
        const plan = (await server.db.kysely.executeQuery({ ...query, sql: explain + query.sql })).rows;
        console.log("TKBOOK", JSON.stringify({ size, metrics, plan }));
      }
      console.log(
        "M4BENCH",
        JSON.stringify({
          size, startupMs, plans,
          counts,
          version: browser.version(),
          results: Array.from({ length: historyEnabled ? 8 : 3 }).map((_, idx) => {
            const samples = runs.filter((r) => r.index === idx).sort((a, b) => a.ms - b.ms);
            expect(samples.map((r) => r.reads)).toEqual(Array(30).fill(idx === 0 ? 0 : 1));
            return { p95: samples[28]!.ms, requests: samples.reduce((a, b) => a + b.reads, 0) };
          }),
        }),
      );
      if (historyEnabled && navigation) {
        await page.goto(url + "&view=list");
        await page.locator("[data-task-row=" + task.id + "] [data-list-open-task]").first().click();
        await el.locator("[part~=comment]").first().waitFor();
        await page.locator("[data-timeline-recent]").click();
        await measureReturn(page, size, () => reads);
      }
    }
  } finally {
    await server.close();
  }
});
