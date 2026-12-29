import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { viewStyleFiles, viewStyles } from "./view-styles.js";
import type { MeResponse, ProjectDto, ProjectViewTabDto } from "@prood/contracts";
import type {
  MembershipId,
  ProjectId,
  ProjectViewTabId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n, createShellI18n } from "@prood/web/i18n";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { shellJaMessages } from "../../apps/web/src/i18n/shell-ja.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { viewsJaMessages } from "../../apps/web/src/i18n/views-ja.js";
import { enMessages } from "../../apps/web/src/i18n/en.js";
import { jaMessages } from "../../apps/web/src/i18n/ja.js";
import { renderProjectSidebar } from "../../apps/web/src/project-sidebar.js";
import {
  renderProjectViewTabs,
  taskFiltersToViewTabFilters,
  viewTabFiltersToTaskFilters,
} from "../../apps/web/src/project-view-tabs.js";
import { ProodShellElement } from "../../apps/web/src/shell.js";
import { ShellWorkspaceRuntime } from "../../apps/web/src/shell-workspace.js";

const rootDir = resolve(import.meta.dirname, "../..");

const wksId = "wks_00000000000000000000000000" as WorkspaceId;
const prjId = "prj_00000000000000000000000000" as ProjectId;
const usrId = "usr_00000000000000000000000000" as UserId;

function readCss(relativePath: string): string {
  if (relativePath === "apps/web/src/styles-views.css") return viewStyles;
  return readFileSync(resolve(rootDir, relativePath), "utf8");
}

/* ------------------------------------------------------------------ */
/* Minimal CSS parsing + WCAG 2.1 contrast helpers                     */
/* ------------------------------------------------------------------ */

function extractBlock(css: string, selector: string): string {
  const start = css.indexOf(selector);
  if (start < 0) {
    throw new Error(`CSS selector not found: ${selector}`);
  }
  const open = css.indexOf("{", start + selector.length);
  if (open < 0) throw new Error(`CSS block has no opening brace: ${selector}`);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    const char = css[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`CSS block is unterminated: ${selector}`);
}

function parseCustomProperties(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[match[1]!] = match[2]!.trim();
  }
  return tokens;
}

function colorToRgb(value: string): [number, number, number] {
  const hex = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
  }
  if (/^#[0-9a-f]{3}$/i.test(hex)) {
    return [
      parseInt(hex[1]! + hex[1]!, 16),
      parseInt(hex[2]! + hex[2]!, 16),
      parseInt(hex[3]! + hex[3]!, 16),
    ];
  }
  const rgb = hex.match(
    /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:\s*[,/]\s*[\d.]+)?\s*\)$/i,
  );
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  throw new Error(`Unsupported color token: ${value}`);
}

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.03928
      ? value / 12.92
      : Math.pow((value + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(colorToRgb(foreground));
  const b = relativeLuminance(colorToRgb(background));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function placeholderSet(value: string): Set<string> {
  return new Set(
    Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (match) => match[1]!),
  );
}

function expectSameSet(actual: Iterable<string>, expected: Iterable<string>) {
  expect([...actual].sort()).toEqual([...expected].sort());
}

/* ------------------------------------------------------------------ */
/* Fixtures / DOM helpers                                              */
/* ------------------------------------------------------------------ */

function installDom() {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  vi.stubGlobal("MouseEvent", win.MouseEvent);
  vi.stubGlobal("CustomEvent", win.CustomEvent);
  vi.stubGlobal("CSSStyleSheet", win.CSSStyleSheet);
  return win;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function project(overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: prjId,
    workspaceId: wksId,
    kind: "general",
    visibility: "workspace",
    name: "Core",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    statuses: [],
    devSettings: null,
    myRole: "member",
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    ...overrides,
  };
}

function viewTab(
  index: number,
  overrides: Partial<ProjectViewTabDto> = {},
): ProjectViewTabDto {
  return {
    id: `vtb_${String(index).padStart(26, "0")}` as ProjectViewTabId,
    workspaceId: wksId,
    projectId: prjId,
    name: `Saved view ${index}`,
    viewKind: "list",
    filters: {},
    icon: null,
    layout: {},
    position: index,
    isDefault: false,
    version: 1,
    createdBy: usrId,
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 1. WCAG token / CSS audit                                           */
/* ------------------------------------------------------------------ */

describe("WCAG 2.1 workbench token and stylesheet audit", () => {
  const styles = readCss("apps/web/src/styles.css");
  const light = parseCustomProperties(extractBlock(styles, ":root"));
  const dark = parseCustomProperties(
    extractBlock(styles, ':root[data-theme="dark"]'),
  );

  const textTokens = [
    "--prood-fg",
    "--prood-muted",
    "--prood-accent",
    "--prood-success",
    "--prood-warning",
    "--prood-danger",
  ];
  const textBackgrounds = [
    "--prood-bg",
    "--prood-surface",
    "--prood-surface-subtle",
  ];

  for (const [label, tokens] of [
    ["light", light],
    ["dark", dark],
  ] as const) {
    it(`keeps all ${label} text tokens at WCAG AA (>= 4.5:1) on every surface`, () => {
      for (const token of textTokens) {
        for (const background of textBackgrounds) {
          const ratio = contrastRatio(tokens[token]!, tokens[background]!);
          expect(
            ratio,
            `${label}: ${token} on ${background} (${ratio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it(`keeps ${label} tint pairs, inverse text and strong borders above their AA floors`, () => {
      const tintPairs: Array<[string, string]> = [
        ["--prood-accent", "--prood-accent-tint"],
        ["--prood-success", "--prood-success-bg"],
        ["--prood-warning", "--prood-warning-bg"],
        ["--prood-danger", "--prood-danger-bg"],
        ["--prood-accent-fg", "--prood-accent"],
        ["--prood-success-fg", "--prood-success"],
        ["--prood-warning-fg", "--prood-warning"],
        ["--prood-danger-fg", "--prood-danger"],
      ];
      for (const [foreground, background] of tintPairs) {
        const ratio = contrastRatio(tokens[foreground]!, tokens[background]!);
        expect(
          ratio,
          `${label}: ${foreground} on ${background} (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      for (const foreground of ["--prood-border-strong", "--prood-focus"]) {
        for (const background of ["--prood-bg", "--prood-surface"]) {
          const ratio = contrastRatio(tokens[foreground]!, tokens[background]!);
          expect(
            ratio,
            `${label}: ${foreground} on ${background} (${ratio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    });
  }

  it("includes every view module once and keeps feature styles out of the shared stylesheet", () => {
    const files = readdirSync(resolve(rootDir, "apps/web/src/styles")).filter(file => file.endsWith(".css"));
    expect([...viewStyleFiles].sort()).toEqual(files.sort());
    const dist = resolve(rootDir, "apps/web/dist");
    const manifest = JSON.parse(readFileSync(resolve(dist, "asset-manifest.json"), "utf8")) as { viewsCss: string; featureCss: Record<string, string>; hashedAssets: string[] };
    const shared = readFileSync(resolve(dist, "." + manifest.viewsCss), "utf8");
    expect(shared).toContain(".prood-shortcuts-btn");
    const features = Object.entries(manifest.featureCss).map(([name, path]) => {
      expect(manifest.hashedAssets).toContain(path);
      const css = readFileSync(resolve(dist, "." + path), "utf8");
      const selector = { schedule: ".prood-schedule{", knowledge: ".prood-knowledge{",
        board: ".prood-board{", messages: ".prood-messages-view{", portfolio: ".pf-page.inv-dialog" }[name]!;
      expect(css).toContain(selector);
      expect(shared).not.toContain(selector);
      return css;
    });
    expect(features).toHaveLength(5);
    const bundled = [shared, ...features].join("\n");
    expect(bundled).not.toContain("@import");
    expect(bundled).toContain(".prood-task-pane");
    // Page-specific rules must follow the shared investment dialog styles.
    const dialog = bundled.indexOf(".inv-dialog{");
    expect(dialog).toBeGreaterThanOrEqual(0);
    expect(bundled.indexOf(".pf-page.inv-dialog")).toBeGreaterThan(dialog);
  });

  it("contains zero hardcoded colors in view and dashboard stylesheets", () => {
    const colorLiteral =
      /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/g;
    for (const path of [
      "apps/web/src/styles-views.css",
      "packages/features/dashboard/browser/styles.css",
    ]) {
      const css = readCss(path);
      const matches = css.match(colorLiteral) ?? [];
      expect(matches, `${path} must use design tokens only`).toEqual([]);
    }
  });

  it("documents the non-color-only default badge and focus ring treatment", () => {
    const viewsCss = readCss("apps/web/src/styles-views.css");
    expect(viewsCss).toMatch(
      /\.prood-view-tab-default\s*\{[^}]*border:\s*1px solid var\(--prood-border-strong\)/,
    );
    expect(viewsCss).toMatch(
      /\.prood-approval-badge\s*\{[^}]*border:\s*1px solid var\(--prood-border\)/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* 2. Build-time catalogs and runtime Japanese resolution              */
/* ------------------------------------------------------------------ */

describe("build-time composed ja/en catalogs", () => {
  it("keeps shell keys, view keys and composed keys exactly aligned", () => {
    expectSameSet(Object.keys(shellEnMessages), Object.keys(shellJaMessages));
    expectSameSet(Object.keys(viewsEnMessages), Object.keys(viewsJaMessages));
    expectSameSet(Object.keys(enMessages), Object.keys(jaMessages));
  });

  it("has no empty messages and identical placeholder sets", () => {
    for (const [label, source, translated] of [
      ["shell", shellEnMessages, shellJaMessages],
      ["views", viewsEnMessages, viewsJaMessages],
      ["composed", enMessages, jaMessages],
    ] as const) {
      for (const [key, english] of Object.entries(source)) {
        const japanese = (translated as Record<string, string>)[key]!;
        expect(typeof japanese, `${label}: ${key} must be translated`).toBe(
          "string",
        );
        expect(english.trim(), `${label}: ${key} English is empty`).not.toBe(
          "",
        );
        expect(japanese.trim(), `${label}: ${key} Japanese is empty`).not.toBe(
          "",
        );
        expectSameSet(placeholderSet(english), placeholderSet(japanese));
      }
    }
  });

  it("resolves every MessageKey directly from the loaded Japanese catalog", async () => {
    const i18n = createShellI18n({ locale: "ja" });
    await i18n.loadLocale("ja");

    const identicalAllowlist = new Set([
      "app.name",
      "nav.searchShortcut",
      "auth.workspaceItem",
      "auth.emailPlaceholder",
      "settings.prefixPlaceholder",
      "audit.scope.project",
      "audit.channel.web",
      "audit.channel.mcp",
      "taskPane.completedAtPlaceholder",
      "workbench.inbox.itemMeta",
      "files.filterPdf",
      "files.badgePdf",
      "attachmentPreview.counter",
    ]);
    const accidentallyEnglish: string[] = [];

    for (const key of Object.keys(enMessages) as Array<keyof typeof enMessages>) {
      // Direct resolution: no English runtime fallback may leak through.
      expect(i18n.t(key), `fallback leaked for ${key}`).toBe(jaMessages[key]);
      if (
        enMessages[key] === jaMessages[key] &&
        !identicalAllowlist.has(key)
      ) {
        accidentallyEnglish.push(key);
      }
    }
    expect(accidentallyEnglish).toEqual([]);
  });

  it("ships locale catalog assets declared in the build manifest", () => {
    const manifest = JSON.parse(
      readFileSync(resolve(rootDir, "apps/web/dist/asset-manifest.json"), "utf8"),
    ) as {
      localeCatalogs?: Record<string, string>;
      hashedAssets?: string[];
    };
    expect(manifest.localeCatalogs?.en).toMatch(/\/assets\/locale-en-/);
    expect(manifest.localeCatalogs?.ja).toMatch(/\/assets\/locale-ja-/);
    for (const url of Object.values(manifest.localeCatalogs ?? {})) {
      expect(manifest.hashedAssets ?? []).toContain(url);
      expect(() =>
        readFileSync(resolve(rootDir, "apps/web/dist", url.replace(/^\//, ""))),
      ).not.toThrow();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 3. Typography unification + Nobita code-block exemption             */
/* ------------------------------------------------------------------ */

describe("typography unification", () => {
  const styles = readCss("apps/web/src/styles.css");
  const viewsCss = readCss("apps/web/src/styles-views.css");

  it("uses the sans token (never mono) for the application body", () => {
    const body = extractBlock(styles, "body");
    expect(body).toMatch(/font-family:\s*var\(--prood-font-sans\)/);
    expect(body).not.toMatch(/--prood-mono/);
  });

  it("keeps Nobita source code monospaced as an explicit exception", () => {
    expect(viewsCss).toMatch(/\.nobita-editor\s+pre/);
    expect(viewsCss).toMatch(/\.nb-code-block/);
    const rule = viewsCss.slice(viewsCss.indexOf(".nobita-editor pre"));
    expect(rule).toMatch(/font-family:\s*var\(--prood-mono\)/);
  });

  it("reserves mono for identifiers/shortcuts and tabular numerals elsewhere", () => {
    expect(viewsCss).toMatch(
      /\.prood-mono\s*\{\s*font-family:\s*var\(--prood-mono\)/,
    );
    expect(styles).toMatch(/\.prood-kbd\s*\{[^}]*font-family:\s*var\(--prood-mono\)/);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Sidebar and custom view tab unit behaviour                       */
/* ------------------------------------------------------------------ */

function renderSidebar(
  overrides: Partial<Parameters<typeof renderProjectSidebar>[0]> = {},
) {
  const i18n = createI18n();
  const onToggleSidebar = vi.fn();
  const onSidebarWidthChange = vi.fn();
  const onSidebarWidthCommit = vi.fn();
  const themeToggle = document.createElement("button");
  themeToggle.setAttribute("data-theme-toggle", "true");
  const localeToggle = document.createElement("button");
  localeToggle.setAttribute("data-locale-toggle", "true");
  const aside = renderProjectSidebar({
    i18n,
    role: "member",
    projects: [project()],
    activeProjectId: prjId,
    pendingDevRetry: false,
    newProjectOpen: false,
    newProjectName: "",
    newProjectVisibility: "workspace",
    newProjectEnableDev: false,
    newProjectPrefix: "",
    creatingProject: false,
    newProjectError: "",
    workspaceDevEnabled: false,
    sidebarWidth: 240,
    sidebarCollapsed: false,
    themeToggle,
    localeToggle,
    onToggleNewProject: vi.fn(),
    onSelectProject: vi.fn(),
    onNewProjectSubmit: vi.fn(),
    onCancelNewProject: vi.fn(),
    onNameChange: vi.fn(),
    onVisibilityChange: vi.fn(),
    onDevToggle: vi.fn(),
    onPrefixChange: vi.fn(),
    onToggleSidebar,
    onSidebarWidthChange,
    onSidebarWidthCommit,
    ...overrides,
  });
  return {
    aside,
    i18n,
    onToggleSidebar,
    onSidebarWidthChange,
    onSidebarWidthCommit,
  };
}

describe("renderProjectSidebar", () => {
  it("exposes an expanded collapse toggle and the display footer", () => {
    installDom();
    const { aside, onToggleSidebar } = renderSidebar();
    const toggle = aside.querySelector<HTMLButtonElement>(
      "[data-sidebar-toggle]",
    )!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe("prood-sidebar-body");
    expect(aside.querySelector("#prood-sidebar-body")).not.toBeNull();
    expect(aside.querySelector("[data-theme-toggle]")).not.toBeNull();
    expect(aside.querySelector("[data-locale-toggle]")).not.toBeNull();
    toggle.click();
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
  });

  it("renders a collapsed state without a resize handle and a false aria-expanded", () => {
    installDom();
    const { aside } = renderSidebar({
      sidebarCollapsed: true,
      unreadInboxCount: 124,
      onSelectView: vi.fn(),
    });
    expect(
      aside.querySelector("[data-sidebar-toggle]")?.getAttribute(
        "aria-expanded",
      ),
    ).toBe("false");
    expect(aside.querySelector("[data-sidebar-resize-handle]")).toBeNull();
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    const inbox = aside.querySelector('[data-nav-view="inbox"]')!;
    expect(inbox.querySelector("[data-sidebar-inbox-count]")?.textContent).toBe("99+");
    expect(inbox.getAttribute("aria-label")).toContain("124");
  });

  it("uses a fallback icon and reserves supplementary labels for private projects", () => {
    installDom();
    const { aside } = renderSidebar();
    const row = aside.querySelector("[data-project-id]")!;
    expect(row.textContent).toBe("Core");
    expect(row.querySelector("svg")).not.toBeNull();
    const named = renderSidebar({ projects: [project({ icon: "rocket", color: "blue" })] });
    const mark = named.aside.querySelector("[data-project-icon]")!;
    expect(mark.querySelector("svg")).not.toBeNull();
    expect(mark.querySelector('[data-project-color="blue"]')).not.toBeNull();
    const custom = renderSidebar({ projects: [project({ icon: "internal-infrastructure" })] });
    expect(custom.aside.querySelector("[data-project-icon]")?.textContent).toBe("I");
    const restricted = renderSidebar({ projects: [project({ visibility: "private" })] });
    expect(restricted.aside.querySelector('[data-project-id] [role="img"]')?.getAttribute("aria-label"))
      .toBe(restricted.i18n.t("project.visibility.private"));
  });

  it.each([false, true])("keeps creation and admin actions unavailable to viewers (collapsed=%s)", (sidebarCollapsed) => {
    installDom();
    const { aside } = renderSidebar({
      sidebarCollapsed,
      role: "viewer",
      onOpenInvite: vi.fn(),
      onSelectView: vi.fn(),
      newProjectOpen: true,
    });
    expect(aside.querySelector("[data-toggle-new-project]")).toBeNull();
    expect(aside.querySelector("[data-new-project-form]")).toBeNull();
    expect(aside.querySelector("[data-open-invite-modal]")).toBeNull();
    expect(aside.querySelector("[data-sidebar-favorites]")).toBeNull();
    expect(aside.querySelector("[data-sidebar-task-favorites]")).toBeNull();
  });

  it("clamps persisted widths into the 180..420 range", () => {
    installDom();
    const wide = renderSidebar({ sidebarWidth: 10_000 }).aside;
    expect(wide.getAttribute("data-sidebar-width")).toBe("420");
    const narrow = renderSidebar({ sidebarWidth: 10 }).aside;
    expect(narrow.getAttribute("data-sidebar-width")).toBe("180");
  });

  it("supports ArrowLeft/ArrowRight/Home/End/Enter keyboard resizing with commit", () => {
    installDom();
    const { aside, onSidebarWidthChange, onSidebarWidthCommit } = renderSidebar();
    const handle = aside.querySelector<HTMLElement>(
      "[data-sidebar-resize-handle]",
    )!;
    expect(handle.getAttribute("aria-valuenow")).toBe("240");

    const press = (key: string) => {
      handle.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
        }),
      );
    };

    press("ArrowRight");
    expect(aside.getAttribute("data-sidebar-width")).toBe("256");
    expect(handle.getAttribute("aria-valuenow")).toBe("256");
    expect(onSidebarWidthChange).toHaveBeenLastCalledWith(256);
    expect(onSidebarWidthCommit).toHaveBeenLastCalledWith(256);

    press("ArrowLeft");
    expect(aside.getAttribute("data-sidebar-width")).toBe("240");

    press("Home");
    expect(aside.getAttribute("data-sidebar-width")).toBe("180");
    press("ArrowLeft");
    expect(aside.getAttribute("data-sidebar-width")).toBe("180");

    press("End");
    expect(aside.getAttribute("data-sidebar-width")).toBe("420");
    press("ArrowRight");
    expect(aside.getAttribute("data-sidebar-width")).toBe("420");

    press("Enter");
    expect(aside.getAttribute("data-sidebar-width")).toBe("240");
  });

  it("ignores resize keys while an IME composition is active", () => {
    installDom();
    const { aside, onSidebarWidthChange, onSidebarWidthCommit } = renderSidebar();
    const handle = aside.querySelector<HTMLElement>(
      "[data-sidebar-resize-handle]",
    )!;

    const composing = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composing, "isComposing", { value: true });
    handle.dispatchEvent(composing);

    const legacy = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(legacy, "keyCode", { value: 229 });
    handle.dispatchEvent(legacy);

    expect(aside.getAttribute("data-sidebar-width")).toBe("240");
    expect(onSidebarWidthChange).not.toHaveBeenCalled();
    expect(onSidebarWidthCommit).not.toHaveBeenCalled();
  });
});

function renderTabs(
  overrides: Partial<Parameters<typeof renderProjectViewTabs>[0]> = {},
) {
  const i18n = createI18n();
  const callbacks = {
    onSelectBuiltin: vi.fn(),
    onSelectTab: vi.fn(),
    onToggleForm: vi.fn(),
    onNameChange: vi.fn(),
    onKindChange: vi.fn(),
    onSaveFiltersChange: vi.fn(),
    onMakeDefaultChange: vi.fn(),
    onSubmit: vi.fn(),
    onCancelForm: vi.fn(),
    onStartRename: vi.fn(),
    onRenameDraftChange: vi.fn(),
    onRenameSubmit: vi.fn(),
    onCancelRename: vi.fn(),
    onMove: vi.fn(),
    onMakeDefault: vi.fn(),
    onDelete: vi.fn(),
  };
  const tabs = [
    viewTab(0, { name: "Board focus", viewKind: "board", isDefault: true }),
    viewTab(1, { name: "Timeline plan", viewKind: "timeline" }),
  ];
  const bar = renderProjectViewTabs({
    i18n,
    tabs,
    activeView: "board",
    activeCustomTabId: null,
    canManage: true,
    loading: false,
    error: "",
    formOpen: false,
    nameDraft: "",
    kindDraft: "list",
    saveFilters: true,
    makeDefault: false,
    renamingTabId: null,
    renameDraft: "",
    submitting: false,
    ...callbacks,
    ...overrides,
  });
  return { bar, i18n, tabs, callbacks };
}

describe("renderProjectViewTabs", () => {
  it("renders built-in and saved tabs, marks the active tab and labels the default badge", () => {
    installDom();
    const { bar, i18n, tabs } = renderTabs();
    expect(
      bar.querySelectorAll("[data-builtin-view-tab]"),
    ).toHaveLength(11);
    expect(
      bar.querySelector('[data-builtin-view-tab="messages"]'),
    ).toBeTruthy();
    expect(
      bar.querySelector('[data-builtin-view-tab="overview"]'),
    ).toBeTruthy();
    expect(
      bar.querySelector('[data-builtin-view-tab="automation"]'),
    ).not.toBeNull();
    expect(
      bar.querySelector('[data-builtin-view-tab="dev-flow"]'),
    ).not.toBeNull();
    const custom = bar.querySelectorAll<HTMLButtonElement>(
      "[data-custom-view-tab]",
    );
    expect(custom).toHaveLength(2);
    expect(custom[0]!.textContent).toBe("Board focus");
    expect(custom[0]!.getAttribute("aria-selected")).toBe("false");
    expect(
      bar.querySelector(
        '[data-builtin-view-tab="board"]',
      )?.getAttribute("aria-selected"),
    ).toBe("true");

    const badge = bar.querySelector<HTMLElement>(
      "[data-view-tab-default-badge]",
    )!;
    expect(badge.textContent).toBe(i18n.t("viewTabs.defaultBadge"));
    expect(badge.getAttribute("aria-label")).toBe(
      i18n.t("viewTabs.defaultBadge"),
    );
    expect(badge.textContent?.trim()).not.toBe("");
    expect(
      bar.querySelectorAll("[data-view-tab-actions]")[0]?.getAttribute(
        "data-view-tab-actions",
      ),
    ).toBe(tabs[0]!.id);
  });

  it("wires add, rename, move, default and delete callbacks", () => {
    installDom();
    const { bar, tabs, callbacks } = renderTabs();
    bar
      .querySelector<HTMLButtonElement>("[data-add-view-tab]")!
      .click();
    expect(callbacks.onToggleForm).toHaveBeenCalledTimes(1);

    bar
      .querySelector<HTMLButtonElement>(
        `[data-move-view-tab-left="${tabs[1]!.id}"]`,
      )!
      .click();
    expect(callbacks.onMove).toHaveBeenCalledWith(tabs[1], -1);
    bar
      .querySelector<HTMLButtonElement>(
        `[data-move-view-tab-right="${tabs[0]!.id}"]`,
      )!
      .click();
    expect(callbacks.onMove).toHaveBeenCalledWith(tabs[0], 1);

    bar
      .querySelector<HTMLButtonElement>(
        `[data-rename-view-tab="${tabs[0]!.id}"]`,
      )!
      .click();
    expect(callbacks.onStartRename).toHaveBeenCalledWith(tabs[0]);

    bar
      .querySelector<HTMLButtonElement>(
        `[data-default-view-tab="${tabs[1]!.id}"]`,
      )!
      .click();
    expect(callbacks.onMakeDefault).toHaveBeenCalledWith(tabs[1]);

    bar
      .querySelector<HTMLButtonElement>(
        `[data-delete-view-tab="${tabs[1]!.id}"]`,
      )!
      .click();
    expect(callbacks.onDelete).toHaveBeenCalledWith(tabs[1]);

    bar
      .querySelector<HTMLButtonElement>(
        `[data-custom-view-tab="${tabs[1]!.id}"]`,
      )!
      .click();
    expect(callbacks.onSelectTab).toHaveBeenCalledWith(tabs[1]);
    bar
      .querySelector<HTMLButtonElement>(
        '[data-builtin-view-tab="list"]',
      )!
      .click();
    expect(callbacks.onSelectBuiltin).toHaveBeenCalledWith("list");
  });

  it("opens the create and rename forms and submits their payloads", () => {
    installDom();
    const create = renderTabs({
      formOpen: true,
      nameDraft: "Sprint board",
      kindDraft: "board",
      saveFilters: true,
      makeDefault: true,
    });
    const nameInput = create.bar.querySelector<HTMLInputElement>(
      "[data-view-tab-name-input]",
    )!;
    expect(nameInput.value).toBe("Sprint board");
    nameInput.value = "Sprint board v2";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(create.callbacks.onNameChange).toHaveBeenCalledWith("Sprint board v2");
    expect(
      create.bar.querySelector<HTMLInputElement>(
        "[data-view-tab-save-filters]",
      )?.checked,
    ).toBe(true);
    expect(
      create.bar.querySelector<HTMLInputElement>("[data-view-tab-default]")
        ?.checked,
    ).toBe(true);
    create.bar
      .querySelector<HTMLFormElement>("[data-view-tab-form]")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(create.callbacks.onSubmit).toHaveBeenCalledTimes(1);

    const renameTab = viewTab(1, { name: "Timeline plan" });
    const rename = renderTabs({
      tabs: [renameTab],
      renamingTabId: renameTab.id,
      renameDraft: "Roadmap",
    });
    const renameInput = rename.bar.querySelector<HTMLInputElement>(
      `[data-rename-view-tab-input="${renameTab.id}"]`,
    )!;
    expect(renameInput.value).toBe("Roadmap");
    rename.bar
      .querySelector<HTMLFormElement>(
        `[data-rename-view-tab-form="${renameTab.id}"]`,
      )!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(rename.callbacks.onRenameSubmit).toHaveBeenCalledWith(renameTab);
  });

  it("enables create/rename submit buttons as soon as a valid draft is typed", () => {
    installDom();
    const create = renderTabs({ formOpen: true, nameDraft: "" });
    const submit = create.bar.querySelector<HTMLButtonElement>(
      "[data-view-tab-submit]",
    )!;
    expect(submit.disabled).toBe(true);
    const nameInput = create.bar.querySelector<HTMLInputElement>(
      "[data-view-tab-name-input]",
    )!;
    nameInput.value = "  Sprint board  ";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(submit.disabled).toBe(false);

    const renameTab = viewTab(1, { name: "Timeline plan" });
    const rename = renderTabs({
      tabs: [renameTab],
      renamingTabId: renameTab.id,
      renameDraft: "",
    });
    const renameSubmit = rename.bar.querySelector<HTMLButtonElement>(
      `[data-rename-view-tab-form="${renameTab.id}"] button[type="submit"]`,
    )!;
    expect(renameSubmit.disabled).toBe(true);
    const renameInput = rename.bar.querySelector<HTMLInputElement>(
      `[data-rename-view-tab-input="${renameTab.id}"]`,
    )!;
    renameInput.value = "Roadmap";
    renameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(renameSubmit.disabled).toBe(false);
  });

  it("hides every write control for viewers while keeping saved tabs selectable", () => {
    installDom();
    const { bar, tabs, callbacks } = renderTabs({ canManage: false });
    expect(bar.querySelector("[data-add-view-tab]")).toBeNull();
    expect(bar.querySelector("[data-view-tab-actions]")).toBeNull();
    expect(bar.querySelector("[data-rename-view-tab]")).toBeNull();
    expect(bar.querySelector("[data-delete-view-tab]")).toBeNull();
    expect(bar.querySelector("[data-default-view-tab]")).toBeNull();
    expect(
      bar.querySelectorAll("[data-custom-view-tab]"),
    ).toHaveLength(2);
    bar
      .querySelector<HTMLButtonElement>(
        `[data-custom-view-tab="${tabs[0]!.id}"]`,
      )!
      .click();
    expect(callbacks.onSelectTab).toHaveBeenCalledWith(tabs[0]);
  });

  it("surfaces loading and conflict errors with status roles", () => {
    installDom();
    const loading = renderTabs({ loading: true });
    expect(
      loading.bar.querySelector("[data-view-tabs-loading]")?.getAttribute("role"),
    ).toBe("status");

    const error = renderTabs({ error: "Reload to resolve a conflict" });
    expect(
      error.bar.querySelector("[data-view-tabs-error]")?.getAttribute("role"),
    ).toBe("alert");
  });

  it("preserves every value in multi-value saved tab filter arrays", () => {
    const taskFilters = viewTabFiltersToTaskFilters({
      status: ["sts_00000000000000000000000001", "sts_00000000000000000000000002"],
      assignee: ["me", "unassigned"],
      dueBucket: ["overdue", "today"],
      completion: "incomplete",
      includeSubtasks: false,
    });
    expect(taskFilters).toEqual({
      status: "sts_00000000000000000000000001,sts_00000000000000000000000002",
      assignee: "me,unassigned",
      dueBucket: "overdue,today",
      completion: "incomplete",
      includeSubtasks: false,
      asOfDate: "",
    });
    expect(taskFiltersToViewTabFilters(taskFilters)).toEqual({
      status: ["sts_00000000000000000000000001", "sts_00000000000000000000000002"],
      assignee: ["me", "unassigned"],
      dueBucket: ["overdue", "today"],
      completion: "incomplete",
      includeSubtasks: false,
    });
  });
});

/* ------------------------------------------------------------------ */
/* 5. ShellWorkspaceRuntime view-tab filters, race guards & locales    */
/* ------------------------------------------------------------------ */

describe("ShellWorkspaceRuntime view-tab & workspace locale regressions", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function createRuntimeHost() {
    const win = installDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const host = new ProodShellElement();
    host.authState = "authenticated";
    host.ensureMountNodes = () => container;
    const i18n = createI18n({ locale: "en" });
    host.setI18n(i18n);
    const runtime = new ShellWorkspaceRuntime(host);
    host.runtime = runtime;
    return { win, host, container, runtime, i18n };
  }

  it("applies saved multi-value filters on custom board tabs and drops stale reorder responses after project switch", async () => {
    const { host, container, runtime } = createRuntimeHost();
    const prjA = "prj_00000000000000000000000001" as ProjectId;
    const prjB = "prj_00000000000000000000000002" as ProjectId;
    const sts1 = "sts_00000000000000000000000001";
    const sts2 = "sts_00000000000000000000000002";
    const tabA1 = viewTab(1, {
      id: "vtb_00000000000000000000000001" as ProjectViewTabId,
      projectId: prjA,
      name: "Filtered Board",
      viewKind: "board",
      filters: {
        status: [sts1, sts2],
        dueBucket: ["overdue", "today"],
        completion: "incomplete",
        includeSubtasks: true,
      },
      position: 0,
    });
    const tabA2 = viewTab(2, {
      id: "vtb_00000000000000000000000002" as ProjectViewTabId,
      projectId: prjA,
      name: "Second Tab",
      viewKind: "list",
      position: 1,
    });
    const tabB1 = viewTab(3, {
      id: "vtb_00000000000000000000000003" as ProjectViewTabId,
      projectId: prjB,
      name: "Project B Tab",
      viewKind: "list",
      position: 0,
    });

    const taskRequestUrls: string[] = [];
    let resolveReorder!: (res: Response) => void;
    const reorderPromise = new Promise<Response>((res) => {
      resolveReorder = res;
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`/api/v1/workspaces/${wksId}/projects`)) {
        return jsonResponse({
          contractVersion: 1,
          projects: [
            { ...project(), id: prjA, name: "Alpha" },
            { ...project(), id: prjB, name: "Beta" },
          ],
        });
      }
      if (url.startsWith(`/api/v1/workspaces/${wksId}/settings`)) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url.includes("/tasks")) {
        taskRequestUrls.push(url);
        return jsonResponse({ contractVersion: 1, tasks: [] });
      }
      if (url.includes("/members")) {
        return jsonResponse({ contractVersion: 1, members: [] });
      }
      if (url.includes("/dev-settings")) {
        return jsonResponse({ contractVersion: 1, dev: null });
      }
      if (url === `/api/v1/projects/${prjA}/views/reorder` && init?.method === "POST") {
        return reorderPromise;
      }
      if (url === `/api/v1/projects/${prjA}/views`) {
        return jsonResponse({ contractVersion: 1, tabs: [tabA1, tabA2] });
      }
      if (url === `/api/v1/projects/${prjB}/views`) {
        return jsonResponse({ contractVersion: 1, tabs: [tabB1] });
      }
      return jsonResponse({ contractVersion: 1 });
    }) as typeof fetch;

    const profile: MeResponse = {
      contractVersion: 1,
      user: {
        id: usrId,
        email: "dev@prood.test",
        displayName: "Dev",
        isInstanceAdmin: true,
      },
      memberships: [
        {
          membershipId: "mbr_00000000000000000000000001" as MembershipId,
          workspaceId: wksId,
          workspaceSlug: "main",
          workspaceName: "Main",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    };
    host.sessionProfile = profile;

    await runtime.applySession(profile);
    taskRequestUrls.length = 0;

    // 1. Selecting custom board tab MUST send its saved multi-value filters.
    const customBtn = container.querySelector<HTMLButtonElement>(
      `[data-custom-view-tab="${tabA1.id}"]`,
    )!;
    customBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(taskRequestUrls.length).toBeGreaterThan(0);
    const boardQuery = new URL(taskRequestUrls[taskRequestUrls.length - 1]!, "http://prood.test").searchParams;
    expect(boardQuery.get("status")).toBe(`${sts1},${sts2}`);
    expect(boardQuery.get("dueBucket")).toBe("overdue,today");
    expect(boardQuery.get("completion")).toBe("incomplete");

    // Switching back to built-in Board fetches unfiltered tasks.
    taskRequestUrls.length = 0;
    container.querySelector<HTMLButtonElement>('[data-builtin-view-tab="board"]')?.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(taskRequestUrls[taskRequestUrls.length - 1]).toBe(
      `/api/v1/projects/${prjA}/tasks`,
    );

    // 2. Start a reorder on Project A, then switch to Project B BEFORE reorder resolves.
    container.querySelector<HTMLButtonElement>(`[data-custom-view-tab="${tabA1.id}"]`)?.click();
    await new Promise((r) => setTimeout(r, 10));
    const moveRightBtn = container.querySelector<HTMLButtonElement>(
      `[data-move-view-tab-right="${tabA1.id}"]`,
    )!;
    moveRightBtn.click();

    // Switch to Project B while reorder for Project A is still pending.
    await (runtime as unknown as { selectProject: (id: ProjectId) => Promise<void> }).selectProject(prjB);
    expect(container.querySelector(`[data-custom-view-tab="${tabB1.id}"]`)).not.toBeNull();

    // Resolve the stale Project A reorder response and confirm Project B's tabs stay untouched.
    resolveReorder(jsonResponse({ contractVersion: 1, tabs: [tabA2, tabA1] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector(`[data-custom-view-tab="${tabB1.id}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-custom-view-tab="${tabA1.id}"]`)).toBeNull();
  });

  it("inherits workspace defaultLocale across workspace switches until the user explicitly chooses a locale", async () => {
    const { host, runtime, i18n } = createRuntimeHost();
    const wksJa = "wks_00000000000000000000000001" as WorkspaceId;
    const wksEn = "wks_00000000000000000000000002" as WorkspaceId;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === `/api/v1/workspaces/${wksJa}/settings`) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksJa,
            defaultLocale: "ja",
            devProjectsEnabled: false,
            timezone: "Asia/Tokyo",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url === `/api/v1/workspaces/${wksEn}/settings`) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksEn,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url.endsWith("/projects")) {
        return jsonResponse({ contractVersion: 1, projects: [] });
      }
      return jsonResponse({ contractVersion: 1 });
    }) as typeof fetch;

    const profile: MeResponse = {
      contractVersion: 1,
      user: {
        id: usrId,
        email: "locale@prood.test",
        displayName: "Locale User",
        isInstanceAdmin: true,
      },
      memberships: [
        {
          membershipId: "mbr_00000000000000000000000002" as MembershipId,
          workspaceId: wksJa,
          workspaceSlug: "jp",
          workspaceName: "JP Workspace",
          role: "admin",
        },
        {
          membershipId: "mbr_00000000000000000000000003" as MembershipId,
          workspaceId: wksEn,
          workspaceSlug: "en",
          workspaceName: "EN Workspace",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    };
    host.sessionProfile = profile;

    await runtime.applySession(profile);
    expect(i18n.getLocale()).toBe("ja");

    // Switching to an English workspace MUST inherit "en" because "ja" was inherited, not explicitly chosen.
    await (runtime as unknown as { selectWorkspace: (id: WorkspaceId) => Promise<void> }).selectWorkspace(wksEn);
    expect(i18n.getLocale()).toBe("en");
  });

  it("persists viewTab in the URL so filtered custom boards survive page reloads", async () => {
    const { win, host, container, runtime } = createRuntimeHost();
    const prjA = "prj_00000000000000000000000001" as ProjectId;
    const sts1 = "sts_00000000000000000000000001";
    const boardTab = viewTab(1, {
      id: "vtb_00000000000000000000000009" as ProjectViewTabId,
      projectId: prjA,
      name: "Urgent Board",
      viewKind: "board",
      filters: {
        status: [sts1],
        completion: "incomplete",
        includeSubtasks: true,
      },
      position: 0,
    });

    const taskRequestUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`/api/v1/workspaces/${wksId}/projects`)) {
        return jsonResponse({
          contractVersion: 1,
          projects: [{ ...project(), id: prjA, name: "Alpha" }],
        });
      }
      if (url.startsWith(`/api/v1/workspaces/${wksId}/settings`)) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url.includes("/tasks")) {
        taskRequestUrls.push(url);
        return jsonResponse({ contractVersion: 1, tasks: [] });
      }
      if (url.includes("/members")) {
        return jsonResponse({ contractVersion: 1, members: [] });
      }
      if (url.includes("/dev-settings")) {
        return jsonResponse({ contractVersion: 1, dev: null });
      }
      if (url === `/api/v1/projects/${prjA}/views`) {
        return jsonResponse({ contractVersion: 1, tabs: [boardTab] });
      }
      return jsonResponse({ contractVersion: 1 });
    }) as typeof fetch;
    globalThis.fetch = fetchMock;

    const profile: MeResponse = {
      contractVersion: 1,
      user: {
        id: usrId,
        email: "board-reload@prood.test",
        displayName: "Reload User",
        isInstanceAdmin: true,
      },
      memberships: [
        {
          membershipId: "mbr_00000000000000000000000009" as MembershipId,
          workspaceId: wksId,
          workspaceSlug: "main",
          workspaceName: "Main",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    };
    host.sessionProfile = profile;
    await runtime.applySession(profile);

    // Select custom board tab -> URL MUST include viewTab=<id> and its filters.
    container
      .querySelector<HTMLButtonElement>(`[data-custom-view-tab="${boardTab.id}"]`)!
      .click();
    await new Promise((r) => setTimeout(r, 15));
    const savedSearch = win.location.search;
    expect(new URLSearchParams(savedSearch).get("view")).toBe("board");
    expect(new URLSearchParams(savedSearch).get("viewTab")).toBe(boardTab.id);

    // Simulate a fresh page reload at the exact serialized URL.
    taskRequestUrls.length = 0;
    const reloadHost = new ProodShellElement();
    reloadHost.authState = "authenticated";
    reloadHost.ensureMountNodes = () => container;
    reloadHost.setI18n(createI18n({ locale: "en" }));
    const reloadRuntime = new ShellWorkspaceRuntime(reloadHost);
    reloadHost.runtime = reloadRuntime;
    reloadHost.sessionProfile = profile;
    await reloadRuntime.applySession(profile);

    expect(taskRequestUrls.length).toBeGreaterThan(0);
    const reloadedQuery = new URL(
      taskRequestUrls[taskRequestUrls.length - 1]!,
      "http://prood.test",
    ).searchParams;
    expect(reloadedQuery.get("status")).toBe(sts1);
    expect(reloadedQuery.get("completion")).toBe("incomplete");
  });

  it("migrates locally stored preferences (e.g. dark theme) on the first partial preference save", async () => {
    const { win, host, runtime } = createRuntimeHost();
    vi.stubGlobal("localStorage", win.localStorage);
    win.localStorage.setItem("prood-theme", "dark");

    const patchPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/me/preferences" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        patchPayloads.push(body);
        return jsonResponse({
          contractVersion: 1,
          preferences: {
            theme: body.theme ?? "light",
            sidebarWidth: body.sidebarWidth ?? 240,
            sidebarCollapsed: body.sidebarCollapsed ?? false,
            locale: body.locale ?? null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url.endsWith("/projects")) {
        return jsonResponse({ contractVersion: 1, projects: [] });
      }
      if (url.endsWith("/settings")) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      return jsonResponse({ contractVersion: 1 });
    }) as typeof fetch;

    const profile: MeResponse = {
      contractVersion: 1,
      user: {
        id: usrId,
        email: "local-prefs@prood.test",
        displayName: "Local Prefs User",
        isInstanceAdmin: true,
      },
      memberships: [
        {
          membershipId: "mbr_00000000000000000000000010" as MembershipId,
          workspaceId: wksId,
          workspaceSlug: "main",
          workspaceName: "Main",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    };
    host.sessionProfile = profile;
    await runtime.applySession(profile);

    // First partial save (collapsing sidebar) MUST carry forward local theme: "dark".
    (runtime as unknown as { toggleSidebar: () => void }).toggleSidebar();
    await new Promise((r) => setTimeout(r, 15));
    expect(patchPayloads).toHaveLength(1);
    expect(patchPayloads[0]).toEqual({
      expectedUpdatedAt: null,
      theme: "dark",
      sidebarCollapsed: true,
    });

    // Subsequent partial save sends only the changed field.
    (runtime as unknown as { commitSidebarWidth: (w: number) => void }).commitSidebarWidth(300);
    await new Promise((r) => setTimeout(r, 15));
    expect(patchPayloads).toHaveLength(2);
    expect(patchPayloads[1]).toEqual({ sidebarWidth: 300, expectedUpdatedAt: "2026-01-01T00:00:00.000Z" });
  });

  it("clears the previous project's custom view tabs immediately on project switch before the new project loads", async () => {
    const { host, container, runtime } = createRuntimeHost();
    const prjA = "prj_00000000000000000000000001" as ProjectId;
    const prjB = "prj_00000000000000000000000002" as ProjectId;
    const tabA = viewTab(1, {
      id: "vtb_00000000000000000000000021" as ProjectViewTabId,
      projectId: prjA,
      name: "Project A Only Tab",
      viewKind: "list",
      filters: {
        status: ["sts_00000000000000000000000099"],
        completion: "incomplete",
        includeSubtasks: true,
      },
      position: 0,
    });
    const tabB = viewTab(2, {
      id: "vtb_00000000000000000000000022" as ProjectViewTabId,
      projectId: prjB,
      name: "Project B Tab",
      viewKind: "list",
      position: 0,
    });

    let resolvePrjBTabs!: (res: Response) => void;
    const prjBTabsPromise = new Promise<Response>((res) => {
      resolvePrjBTabs = res;
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`/api/v1/workspaces/${wksId}/projects`)) {
        return jsonResponse({
          contractVersion: 1,
          projects: [
            { ...project(), id: prjA, name: "Alpha" },
            { ...project(), id: prjB, name: "Beta" },
          ],
        });
      }
      if (url.startsWith(`/api/v1/workspaces/${wksId}/settings`)) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url.includes("/tasks")) {
        return jsonResponse({ contractVersion: 1, tasks: [] });
      }
      if (url.includes("/members")) {
        return jsonResponse({ contractVersion: 1, members: [] });
      }
      if (url.includes("/dev-settings")) {
        return jsonResponse({ contractVersion: 1, dev: null });
      }
      if (url === `/api/v1/projects/${prjA}/views`) {
        return jsonResponse({ contractVersion: 1, tabs: [tabA] });
      }
      if (url === `/api/v1/projects/${prjB}/views`) {
        return prjBTabsPromise;
      }
      return jsonResponse({ contractVersion: 1 });
    }) as typeof fetch;

    const profile: MeResponse = {
      contractVersion: 1,
      user: {
        id: usrId,
        email: "switch-tabs@prood.test",
        displayName: "Switch Tabs User",
        isInstanceAdmin: true,
      },
      memberships: [
        {
          membershipId: "mbr_00000000000000000000000011" as MembershipId,
          workspaceId: wksId,
          workspaceSlug: "main",
          workspaceName: "Main",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    };
    host.sessionProfile = profile;
    await runtime.applySession(profile);
    expect(container.querySelector(`[data-custom-view-tab="${tabA.id}"]`)).not.toBeNull();

    // Start switching to Project B while Project B's /views request is still pending.
    const switchPromise = (
      runtime as unknown as { selectProject: (id: ProjectId) => Promise<void> }
    ).selectProject(prjB);

    // Project A's custom tab MUST already be cleared from the rendered tab bar!
    expect(container.querySelector(`[data-custom-view-tab="${tabA.id}"]`)).toBeNull();

    // Resolve Project B's tabs and confirm only Project B's tab appears.
    resolvePrjBTabs(jsonResponse({ contractVersion: 1, tabs: [tabB] }));
    await switchPromise;
    expect(container.querySelector(`[data-custom-view-tab="${tabB.id}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-custom-view-tab="${tabA.id}"]`)).toBeNull();
  });

  it("reconciles activeView and taskFilters when reloadViewTabs refreshes an updated active tab", async () => {
    const { host, container, runtime } = createRuntimeHost();
    const prjA = "prj_00000000000000000000000001" as ProjectId;
    const tabId = "vtb_00000000000000000000000031" as ProjectViewTabId;
    let currentTab = viewTab(1, {
      id: tabId,
      projectId: prjA,
      name: "Live Board",
      viewKind: "board",
      filters: {
        completion: "incomplete",
        includeSubtasks: true,
      },
      position: 0,
    });

    const taskRequestUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`/api/v1/workspaces/${wksId}/projects`)) {
        return jsonResponse({
          contractVersion: 1,
          projects: [{ ...project(), id: prjA, name: "Alpha" }],
        });
      }
      if (url.startsWith(`/api/v1/workspaces/${wksId}/settings`)) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url.includes("/tasks")) {
        taskRequestUrls.push(url);
        return jsonResponse({ contractVersion: 1, tasks: [] });
      }
      if (url.includes("/members")) {
        return jsonResponse({ contractVersion: 1, members: [] });
      }
      if (url.includes("/dev-settings")) {
        return jsonResponse({ contractVersion: 1, dev: null });
      }
      if (url === `/api/v1/projects/${prjA}/views`) {
        return jsonResponse({ contractVersion: 1, tabs: [currentTab] });
      }
      return jsonResponse({ contractVersion: 1 });
    }) as typeof fetch;

    const profile: MeResponse = {
      contractVersion: 1,
      user: {
        id: usrId,
        email: "reconcile-tabs@prood.test",
        displayName: "Reconcile Tabs User",
        isInstanceAdmin: true,
      },
      memberships: [
        {
          membershipId: "mbr_00000000000000000000000012" as MembershipId,
          workspaceId: wksId,
          workspaceSlug: "main",
          workspaceName: "Main",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    };
    host.sessionProfile = profile;
    await runtime.applySession(profile);

    container.querySelector<HTMLButtonElement>(`[data-custom-view-tab="${tabId}"]`)!.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(runtime.getActiveView()).toBe("board");

    // Simulate a remote update changing viewKind -> "list" and completion -> "completed".
    currentTab = viewTab(2, {
      id: tabId,
      projectId: prjA,
      name: "Live Board",
      viewKind: "list",
      filters: {
        completion: "completed",
        includeSubtasks: true,
      },
      position: 0,
      version: 2,
    });
    taskRequestUrls.length = 0;
    await (runtime as unknown as { reloadViewTabs: (force?: boolean) => Promise<void> }).reloadViewTabs(true);
    await new Promise((r) => setTimeout(r, 15));

    expect(runtime.getActiveView()).toBe("list");
    expect(taskRequestUrls.length).toBeGreaterThan(0);
    const updatedQuery = new URL(
      taskRequestUrls[taskRequestUrls.length - 1]!,
      "http://prood.test",
    ).searchParams;
    expect(updatedQuery.get("completion")).toBe("completed");
  });

  it("disables filter saving for dashboard/notes view kinds and clears custom tab selection on same-project switchToList", async () => {
    const { win, host, container, runtime } = createRuntimeHost();
    const prjA = "prj_00000000000000000000000001" as ProjectId;
    const tabId = "vtb_00000000000000000000000041" as ProjectViewTabId;
    const savedBoard = viewTab(1, {
      id: tabId,
      projectId: prjA,
      name: "Filtered Board",
      viewKind: "board",
      filters: {
        completion: "incomplete",
        includeSubtasks: true,
      },
      position: 0,
    });

    const createPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`/api/v1/workspaces/${wksId}/projects`)) {
        return jsonResponse({
          contractVersion: 1,
          projects: [{ ...project(), id: prjA, name: "Alpha" }],
        });
      }
      if (url.startsWith(`/api/v1/workspaces/${wksId}/settings`)) {
        return jsonResponse({
          contractVersion: 1,
          settings: {
            workspaceId: wksId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });
      }
      if (url.includes("/tasks")) {
        return jsonResponse({ contractVersion: 1, tasks: [] });
      }
      if (url.includes("/members")) {
        return jsonResponse({ contractVersion: 1, members: [] });
      }
      if (url.includes("/dev-settings")) {
        return jsonResponse({ contractVersion: 1, dev: null });
      }
      if (url === `/api/v1/projects/${prjA}/views` && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        createPayloads.push(body);
        return jsonResponse({ contractVersion: 1, tab: savedBoard }, 201);
      }
      if (url === `/api/v1/projects/${prjA}/views`) {
        return jsonResponse({ contractVersion: 1, tabs: [savedBoard] });
      }
      return jsonResponse({ contractVersion: 1 });
    }) as typeof fetch;

    const profile: MeResponse = {
      contractVersion: 1,
      user: {
        id: usrId,
        email: "search-tab@prood.test",
        displayName: "Search Tab User",
        isInstanceAdmin: true,
      },
      memberships: [
        {
          membershipId: "mbr_00000000000000000000000013" as MembershipId,
          workspaceId: wksId,
          workspaceSlug: "main",
          workspaceName: "Main",
          role: "admin",
        },
      ],
      preferences: {
        theme: "light",
        sidebarWidth: 240,
        sidebarCollapsed: false,
        locale: null,
        updatedAt: null,
      },
    };
    host.sessionProfile = profile;
    await runtime.applySession(profile);

    // 1. Select custom board tab -> URL has viewTab.
    container.querySelector<HTMLButtonElement>(`[data-custom-view-tab="${tabId}"]`)!.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(new URLSearchParams(win.location.search).get("viewTab")).toBe(tabId);

    // Creating a dashboard tab while filtered MUST disable save-filters checkbox and omit filters.
    container.querySelector<HTMLButtonElement>("[data-add-view-tab]")!.click();
    const kindSelect = container.querySelector<HTMLSelectElement>("[data-view-tab-kind-select]")!;
    const saveFiltersBox = container.querySelector<HTMLInputElement>("[data-view-tab-save-filters]")!;
    const nameInput = container.querySelector<HTMLInputElement>("[data-view-tab-name-input]")!;
    expect(saveFiltersBox.disabled).toBe(false);
    kindSelect.value = "dashboard";
    kindSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(saveFiltersBox.disabled).toBe(true);
    expect(saveFiltersBox.checked).toBe(false);
    nameInput.value = "Metrics";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    container
      .querySelector<HTMLFormElement>("[data-view-tab-form]")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(createPayloads).toHaveLength(1);
    expect(createPayloads[0]!.viewKind).toBe("dashboard");
    expect(createPayloads[0]!.filters).toBeUndefined();

    // 2. Same-project search switch (selectProject(prjA, true, true)) MUST clear viewTab from URL.
    await (
      runtime as unknown as {
        selectProject: (
          id: ProjectId,
          switchToList?: boolean,
          preserveHighlight?: boolean,
        ) => Promise<void>;
      }
    ).selectProject(prjA, true, true);
    expect(runtime.getActiveView()).toBe("list");
    expect(new URLSearchParams(win.location.search).get("viewTab")).toBeNull();
  });
});
