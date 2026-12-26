import { expect, it } from "vitest";
import { inspectList, limits, type Locale } from "../loading/budget.js";

function list(locale: Locale) {
  return {
    path: "/chunks/shared-ABC.js", bytes: limits[locale] - 100,
    inputs: ["src/task-list.ts", "src/i18n/views-" + locale + ".ts"],
  };
}

for (const locale of ["ja", "en"] as const) {
  it("counts unique assets and warns only above the " + locale + " budget", () => {
    const css = { path: "/assets/views-ABC.css", bytes: 100 };
    const assets = [list(locale), list(locale), css];
    expect(inspectList(locale, assets, [])).toEqual({ bytes: limits[locale], count: 2, warnings: [] });
    const extra = { path: "/assets/other.css", bytes: 1 };
    expect(inspectList(locale, [...assets, extra], []).warnings)
      .toEqual(["JS + CSS exceeds budget by 1 B"]);
  });
}

it.each(["src/task-pane.ts", "src/task-pane/comments-section.ts", "src/task-board.ts",
  "src/i18n/views-en.ts", "../../node_modules/@nobita/element/dist/index.js"])(
  "detects %s even inside a shared JS chunk", source => {
    const asset = list("ja");
    asset.inputs.push(source);
    expect(inspectList("ja", [asset], []).warnings).toEqual(["Deferred JS loaded: " + source]);
  },
);

it("reports a deferred stylesheet and an incomplete observation", () => {
  const path = "/assets/schedule-ABC.css";
  const result = inspectList("en", [{ path, bytes: 20 }, { path: "/unknown.js", bytes: 1 }], [path]);
  expect(result.warnings).toEqual([
    "Deferred CSS loaded: " + path,
    "Unmapped JS: /unknown.js",
    "Incomplete sample: missing src/task-list.ts",
    "Incomplete sample: missing src/i18n/views-en.ts",
  ]);
});
