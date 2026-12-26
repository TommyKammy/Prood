import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { resolve, basename } from "node:path";
import { api, createTask, startE2EServer } from "../e2e/helpers.js";
import { setupBoard } from "../e2e/phase32-board.js";

const dist = resolve(process.env.WEB_DIST ?? "apps/web/dist");
const meta = JSON.parse(readFileSync(resolve(dist, "metafile.json"), "utf8"));
const sizes = new Map<string, number>();

async function assets(page: Page) {
  const entries = await page.evaluate(() => performance.getEntriesByType("resource")
    .map(entry => entry as PerformanceResourceTiming)
    .filter(e => /\.(js|css)$/.test(e.name))
    .map(e => ({ file: new URL(e.name).pathname, bytes: e.decodedBodySize,
      transfer: e.transferSize, start: e.startTime, end: e.responseEnd })));
  let js = 0, css = 0, transfer = 0, gzip = 0;
  for (const e of entries) {
    if (e.file.endsWith(".js")) js += e.bytes;
    else css += e.bytes;
    transfer += e.transfer;
    const path = resolve(dist, "." + e.file);
    if (!sizes.has(path)) sizes.set(path, gzipSync(readFileSync(path), { level: 9 }).length);
    gzip += sizes.get(path)!;
  }
  return { js, css, transfer, gzip, requests: entries.length, entries };
}

for (const locale of ["ja", "en"]) test(locale, async ({ browser, page }) => {
  const server = await startE2EServer({ webDistDir: dist });
  try {
    const { jar, project, url, a } = await setupBoard(server, page);
    expect((await api(server.baseURL, "/api/v1/me/preferences", {
      jar, method: "PATCH", json: { locale },
    })).status).toBe(200);
    for (let i = 0; i < 20; i++) await createTask(server, jar, project.id, { title: "Bench " + i });
    const storageState = await page.context().storageState();
    const list = url.replace("view=board", "view=list");
    const count = Number(process.env.SAMPLES ?? 10);
    const rows: Record<string, number>[] = [];
    for (let i = -2; i < count; i++) {
      const p = await browser.newPage({ storageState });
      p.setDefaultTimeout(20000);
      if (process.env.SLOW) {
        const session = await p.context().newCDPSession(p);
        await session.send("Network.enable");
        await session.send("Network.emulateNetworkConditions", {
          offline: false, latency: 80, downloadThroughput: 625000, uploadThroughput: 250000,
        });
      }
      const ready = (selector: string) => p.waitForFunction(s => {
        const el = document.querySelector(s);
        return !!el?.getBoundingClientRect().height && !el.matches(":disabled");
      }, selector);
      const open = '[data-task-row="' + a.id + '"] [data-list-open-task]';
      const preview = "[data-task-desc-preview]";
      const measure = async (action: () => Promise<unknown>, selector: string) => {
        const start = performance.now();
        await action();
        if (selector.includes(".nb-body")) await p.locator(selector).first().waitFor();
        else await ready(selector);
        return performance.now() - start;
      };
      const navigate = (url: string) => p.goto(url, { waitUntil: "commit" });
      const cold = await measure(() => navigate(list), open);
      const initial = await assets(p);
      const detail = await measure(() => p.click(open), preview);
      const directUrl = p.url();
      const edit = await measure(() => p.click(preview), "[data-task-desc-editor] .nb-body");
      const edited = await assets(p);
      await p.click("[data-task-pane-close]");
      await p.waitForSelector("[data-task-pane]", { state: "detached" });
      const search = await measure(() => p.keyboard.press("Control+k"), "[data-search-input]");
      await p.keyboard.press("Escape");
      const board = await measure(() => p.click("[data-builtin-view-tab=board]"), "[data-board-card]");
      const warm = await measure(() => navigate(list), open);
      const revisit = await assets(p);
      const direct = await measure(() => navigate(directUrl), preview);
      if (i === 0) {
        const sources = initial.entries.map(e => meta.outputs["dist" + e.file]?.entryPoint ?? basename(e.file));
        console.log("ASSETS", locale, browser.version(), JSON.stringify({ sources, initial, edited, revisit }));
      }
      if (i >= 0) rows.push({ cold, detail, edit, search, board, warm, direct,
        js: initial.js, css: initial.css, requests: initial.requests, gzip: initial.gzip,
        transfer: initial.transfer, revisitTransfer: revisit.transfer, editedJs: edited.js });
      await p.close();
    }
    for (const key of Object.keys(rows[0]!)) {
      const values = rows.map(row => row[key]!).sort((a,b) => a-b);
      const mid = values.length / 2;
      console.log(locale, key, ((values[Math.ceil(mid)-1]! + values[Math.floor(mid)]!) / 2).toFixed(1),
        values[Math.ceil(count * .9)-1]!.toFixed(1));
    }
  } finally {
    await server.close();
  }
});
