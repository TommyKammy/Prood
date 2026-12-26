import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "@prood/web/i18n";
import {
  computeOverflowTabs,
  renderProjectViewTabs,
} from "../../apps/web/src/project-view-tabs.js";

function installHappyDom(): Window {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("HTMLButtonElement", win.HTMLButtonElement);
  vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
  vi.stubGlobal("Node", win.Node);
  return win;
}

function walkTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === "dist" || entry === "node_modules") continue;
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, acc);
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      acc.push(full);
    }
  }
  return acc;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Phase 26.5 Batch 1: UX-190a tab overflow & UX-190d CSP/overview fixes", () => {
  it("computes clipped tabs with 2px subpixel tolerance", () => {
    const listRect = { left: 100, right: 500 };
    expect(
      computeOverflowTabs(listRect, [
        { key: "overview", left: 100, right: 180 },
        { key: "list", left: 184, right: 260 },
        { key: "board", left: 264, right: 501.5 }, // within 2px tolerance
      ]),
    ).toEqual([]);

    expect(
      computeOverflowTabs(listRect, [
        { key: "overview", left: 60, right: 140 }, // clipped left
        { key: "list", left: 144, right: 260 }, // visible
        { key: "notes", left: 480, right: 560 }, // partially clipped right
        { key: "automation", left: 564, right: 640 }, // fully clipped right
      ]),
    ).toEqual(["overview", "notes", "automation"]);

    expect(
      computeOverflowTabs({ left: 100, right: 100 }, [
        { key: "list", left: 100, right: 200 },
      ]),
    ).toEqual([]);
  });

  it("renders scroller wrapper, scroll buttons, and overflow trigger labels", () => {
    installHappyDom();
    const i18n = createI18n({ locale: "ja" });
    const bar = renderProjectViewTabs({
      i18n,
      tabs: [],
      activeView: "list",
      activeCustomTabId: null,
      canManage: true,
      loading: false,
      error: "",
      formOpen: false,
      nameDraft: "",
      kindDraft: "list",
      saveFilters: false,
      makeDefault: false,
      renamingTabId: null,
      renameDraft: "",
      submitting: false,
      onSelectBuiltin: () => {},
      onSelectTab: () => {},
      onToggleForm: () => {},
      onNameChange: () => {},
      onKindChange: () => {},
      onSaveFiltersChange: () => {},
      onMakeDefaultChange: () => {},
      onSubmit: () => {},
      onCancelForm: () => {},
      onStartRename: () => {},
      onRenameDraftChange: () => {},
      onRenameSubmit: () => {},
      onCancelRename: () => {},
      onMove: () => {},
      onMakeDefault: () => {},
      onDelete: () => {},
    });

    const scroller = bar.querySelector(".prood-view-tab-scroller");
    expect(scroller).not.toBeNull();
    expect(scroller?.getAttribute("data-overflow-left")).toBe("false");
    expect(scroller?.getAttribute("data-overflow-right")).toBe("false");
    expect(scroller?.querySelector('[data-tab-scroll="prev"]')).not.toBeNull();
    expect(scroller?.querySelector('[data-tab-scroll="next"]')).not.toBeNull();
    expect(scroller?.querySelector(".prood-view-tab-list")).not.toBeNull();

    const moreBtn = bar.querySelector("[data-views-more]");
    expect(moreBtn).not.toBeNull();
    expect(moreBtn?.querySelector(".prood-tab-more-full")?.textContent).toBe("•••");
    expect(moreBtn?.querySelector(".prood-tab-more-compact")?.textContent).toBe("•••");
  });

  it("removes inline style attributes from project-overview-view and uses CSP-safe classes & date tokens", () => {
    const src = [
      "apps/web/src/project-overview-view.ts",
      ...walkTsFiles("apps/web/src/project-overview"),
    ].map(file => readFileSync(file, "utf8")).join("\n");
    expect(src).not.toMatch(/style:\s*`/);
    expect(src).not.toContain("portfolioColorVar");
    expect(src).toContain("prood-avatar-tone--");
    expect(src).toContain("prood-overview-portfolio-dot prood-project-color-dot");
    expect(src).toContain("prood-date-token");
    expect(src).toContain("prood-overview-date-range");

    const css = readFileSync("apps/web/src/styles-project-overview.css", "utf8");
    expect(css).toContain(".prood-date-token");
    expect(css).toContain("white-space: nowrap");
    expect(css).toContain('.prood-overview-avatar:not([class*="prood-avatar-tone--"])');
  });

  it("contains no HTML inline style attributes in apps/web/src or packages/features", () => {
    const files = [
      ...walkTsFiles("apps/web/src"),
      ...walkTsFiles("packages/features"),
    ];
    const violations: string[] = [];
    const patterns = [
      /setAttribute\(["']style["']/,
      /attrs:\s*\{[\s\S]{0,200}?\bstyle\s*:/,
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      for (const pattern of patterns) {
        if (pattern.test(content)) {
          violations.push(`${file} matched ${pattern}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
