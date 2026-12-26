import { appendFileSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { api, startE2EServer } from "../e2e/helpers.js";
import { setupBoard } from "../e2e/phase32-board.js";
import { inspectList, limits } from "./budget.js";

const dist = resolve("apps/web/dist");
const { outputs } = JSON.parse(readFileSync(resolve(dist, "metafile.json"), "utf8"));
const manifest = JSON.parse(readFileSync(resolve(dist, "asset-manifest.json"), "utf8"));

for (const locale of ["ja", "en"] as const) {
  test("initial list assets " + locale, async ({ page }) => {
    const server = await startE2EServer({ webDistDir: dist });
    try {
      const { jar, url, a } = await setupBoard(server, page);
      expect((await api(server.baseURL, "/api/v1/me/preferences", {
        jar, method: "PATCH", json: { locale },
      })).status).toBe(200);
      const paths = new Set<string>();
      page.on("request", request => {
        const resource = new URL(request.url());
        if (resource.origin === server.baseURL && /\.(js|css)$/.test(resource.pathname)) {
          paths.add(resource.pathname);
        }
      });
      await page.goto(url.replace("view=board", "view=list"));
      await expect(page.locator('[data-task-row="' + a.id + '"] [data-list-open-task]').first())
        .toBeEnabled({ timeout: 20_000 });
      await expect(page.locator("[data-nav-view=list]")).toHaveText(locale === "ja" ? "一覧" : "List");
      // Include post-render imports without waiting for the persistent SSE stream.
      await page.waitForTimeout(500);
      const assets = [...paths].map(path => {
        const output = outputs["dist" + path];
        return { path, bytes: statSync(resolve(dist, "." + path)).size,
          inputs: output ? Object.keys(output.inputs) : undefined };
      });
      const { bytes, count, warnings } = inspectList(locale, assets, Object.values(manifest.featureCss));
      for (const path of [manifest.shellCss, manifest.viewsCss]) {
        if (!paths.has(path)) warnings.push("Missing stylesheet: " + path);
      }
      const summary = "List (" + locale + "): " + bytes + " / " + limits[locale] + " B, " + count + " assets";
      console.log(summary);
      for (const warning of warnings) console.warn("::warning title=List " + locale + "::" + warning);
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          ["### " + summary, ...warnings.map(w => "- ⚠️ " + w), ""].join("\n") + "\n");
      }
    } finally {
      await server.close();
    }
  });
}
