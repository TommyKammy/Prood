import { expect, test, type Page } from "@playwright/test";
import type {
  CreateWorkspaceResponse,
  NoteResponse,
  ProjectResponse,
  TaskApprovalResponse,
  TaskResponse,
  UserUiPreferencesResponse,
} from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  MEMBER_EMAIL,
  USER_PASSWORD,
  VIEWER_EMAIL,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  inviteUser,
  defaultWorkspaceClock,
  startE2EServer,
  toggleSidebarTheme,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

interface PageHealth {
  cspViolations: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

async function attachHealthListeners(page: Page): Promise<PageHealth> {
  const health: PageHealth = {
    cspViolations: [],
    consoleErrors: [],
    pageErrors: [],
  };
  await page.addInitScript(() => {
    const violations: string[] = [];
    (
      window as unknown as Record<string, unknown>
    ).__proodStage321CspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(
        `${event.violatedDirective} :: ${event.blockedURI || event.sourceFile || "inline"}`,
      );
    });
  });
  page.on("console", (message) => {
    if (message.type() === "error") health.consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => health.pageErrors.push(String(error)));
  return health;
}

async function assertCleanHealth(page: Page, health: PageHealth): Promise<void> {
  const csp = await page.evaluate(
    () =>
      ((
        window as unknown as Record<string, unknown>
      ).__proodStage321CspViolations as string[] | undefined) ?? [],
  );
  expect(csp, "Expected zero CSP violations").toEqual([]);
  expect(health.consoleErrors, "Expected zero console errors").toEqual([]);
  expect(health.pageErrors, "Expected zero page errors").toEqual([]);
}

async function signIn(
  page: Page,
  baseURL: string,
  email: string,
  password: string,
  health?: PageHealth,
): Promise<void> {
  await page.goto(baseURL);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await expect(page.locator("[data-nav-view='list']")).toBeVisible();
  // The pre-auth `/api/v1/me` probe intentionally returns 401.
  if (health) health.consoleErrors.length = 0;
}

async function selectWorkspaceAndProject(
  page: Page,
  workspaceId: string,
  projectId: string,
  health?: PageHealth,
): Promise<void> {
  await page.locator("[data-workspace-select]").selectOption(workspaceId);
  await page.locator(`[data-project-id="${projectId}"]`).click();
  await expect(page.locator("[data-project-view-tabs]")).toBeVisible();
  // A persisted default view tab may auto-apply; always start from the list.
  await page.locator("[data-nav-view='list']").click();
  await expect(page.locator("[data-list-toolbar]")).toBeVisible();
  if (health) health.consoleErrors.length = 0;
}

async function waitForPreferences(
  baseURL: string,
  jar: CookieJar,
  expected: Partial<{
    theme: string;
    sidebarWidth: number;
    sidebarCollapsed: boolean;
    locale: string | null;
  }>,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const res = await api<UserUiPreferencesResponse>(
          baseURL,
          "/api/v1/me/preferences",
          { jar },
        );
        if (res.status !== 200) return false;
        const prefs = res.data.preferences;
        return (
          (expected.theme === undefined || prefs.theme === expected.theme) &&
          (expected.sidebarWidth === undefined ||
            prefs.sidebarWidth === expected.sidebarWidth) &&
          (expected.sidebarCollapsed === undefined ||
            prefs.sidebarCollapsed === expected.sidebarCollapsed) &&
          (expected.locale === undefined || prefs.locale === expected.locale)
        );
      },
      { timeout: 15_000, intervals: [100, 200, 500] },
    )
    .toBe(true);
}

async function createDefaultBoardTab(
  baseURL: string,
  jar: CookieJar,
  projectId: string,
  name: string,
): Promise<string> {
  const res = await api<{
    tab: { id: string };
  }>(baseURL, `/api/v1/projects/${projectId}/views`, {
    method: "POST",
    jar,
    json: {
      name,
      viewKind: "board",
      filters: { completion: "incomplete" },
      isDefault: true,
      idempotencyKey: `e2e-21-${name.replace(/\s+/g, "-")}`,
    },
  });
  expect(res.status).toBe(201);
  return res.data.tab.id;
}

async function createNoteWithCodeBlock(
  baseURL: string,
  jar: CookieJar,
  workspaceId: string,
  projectId: string,
): Promise<string> {
  const res = await api<NoteResponse>(
    baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar,
      json: {
        projectId,
        title: "Runbook",
        docJson: JSON.stringify({
          version: 1,
          id: "doc_stage3_21",
          title: "Runbook",
          blocks: [
            {
              id: "b_stage3_21_intro",
              type: "paragraph",
              text: [{ text: "Deployment checklist and code sample." }],
              props: {},
              children: [],
            },
            {
              id: "b_stage3_21_code",
              type: "code",
              text: [{ text: "const ready = true;\nconsole.log(ready);" }],
              props: {},
              children: [],
            },
          ],
        }),
      },
    },
  );
  expect(res.status).toBe(201);
  return res.data.note.id;
}

/* ------------------------------------------------------------------ */
/* Real-browser WCAG AA audit                                         */
/* ------------------------------------------------------------------ */

interface ContrastFailure {
  text: string;
  element: string;
  foreground: string;
  background: string;
  ratio: number;
  fontSize: string;
  required: number;
}

interface ContrastAudit {
  failures: ContrastFailure[];
  checked: number;
  checkedInShadow: number;
}

async function auditVisibleTextContrast(page: Page): Promise<ContrastAudit> {
  return page.evaluate(() => {
    type Rgba = [number, number, number, number];

    function parseColor(input: string): Rgba {
      const match = input.match(/rgba?\(([^)]+)\)/);
      if (!match) return [0, 0, 0, 0];
      const parts = match[1]!
        .split(/[,\s/]+/)
        .filter(Boolean)
        .map(Number);
      return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
    }

    function luminance(color: Rgba): number {
      const channels = color.slice(0, 3).map((channel) => {
        const value = channel / 255;
        return value <= 0.03928
          ? value / 12.92
          : Math.pow((value + 0.055) / 1.055, 2.4);
      });
      return (
        0.2126 * channels[0]! +
        0.7152 * channels[1]! +
        0.0722 * channels[2]!
      );
    }

    function composite(top: Rgba, bottom: Rgba): Rgba {
      const alpha = top[3];
      const outAlpha = alpha + bottom[3] * (1 - alpha);
      if (outAlpha === 0) return [0, 0, 0, 0];
      const channel = (index: number) =>
        (top[index]! * alpha +
          bottom[index]! * bottom[3] * (1 - alpha)) /
        outAlpha;
      return [channel(0), channel(1), channel(2), outAlpha];
    }

    function ratio(a: Rgba, b: Rgba): number {
      const la = luminance(a);
      const lb = luminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    }

    function ancestorChain(element: Element): Element[] {
      const chain: Element[] = [];
      let current: Element | null = element;
      while (current) {
        chain.push(current);
        const parent: Element | null = current.parentElement;
        if (parent) {
          current = parent;
          continue;
        }
        const root = current.getRootNode();
        current =
          root instanceof ShadowRoot && root.host ? root.host : null;
      }
      return chain;
    }

    function effectiveBackground(element: Element): Rgba {
      const chain = ancestorChain(element).reverse();
      let background: Rgba = [255, 255, 255, 1];
      for (const node of chain) {
        const style = getComputedStyle(node);
        const layer = parseColor(style.backgroundColor);
        if (layer[3] > 0) {
          background = composite(layer, background);
        }
      }
      return background;
    }

    function effectiveOpacity(element: Element): number {
      let opacity = 1;
      for (const node of ancestorChain(element)) {
        const value = Number(getComputedStyle(node).opacity);
        if (Number.isFinite(value)) opacity *= value;
      }
      return Math.max(0, Math.min(1, opacity));
    }

    function describe(element: Element): string {
      const id = element.id ? `#${element.id}` : "";
      const cls =
        typeof element.className === "string" && element.className.trim()
          ? `.${element.className.trim().split(/\s+/).join(".")}`
          : "";
      return `${element.tagName.toLowerCase()}${id}${cls}`;
    }

    const elements: Element[] = [];
    const roots: ParentNode[] = [document];
    while (roots.length > 0) {
      const root = roots.pop()!;
      for (const element of root.querySelectorAll("*")) {
        elements.push(element);
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }

    const failures: ContrastFailure[] = [];
    const seen = new Set<Element>();
    let checked = 0;
    let checkedInShadow = 0;

    for (const element of elements) {
      if (seen.has(element)) continue;
      seen.add(element);
      const tag = element.tagName.toLowerCase();
      if (
        tag === "script" ||
        tag === "style" ||
        tag === "noscript" ||
        tag === "template" ||
        tag === "option" ||
        tag === "select" ||
        tag === "textarea" ||
        tag === "svg" ||
        tag === "path"
      ) {
        continue;
      }
      if (
        element.matches(
          ":disabled, [aria-disabled='true'], [data-contrast-exempt]",
        )
      ) {
        continue;
      }
      const text = Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) continue;

      const style = getComputedStyle(element);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.display === "contents"
      ) {
        continue;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const opacity = effectiveOpacity(element);
      if (opacity < 0.05) continue;

      const foreground = parseColor(style.color);
      if (foreground[3] === 0) continue;
      const background = effectiveBackground(element);
      const fadedForeground: Rgba = [
        foreground[0],
        foreground[1],
        foreground[2],
        foreground[3] * opacity,
      ];
      const compositedForeground = composite(fadedForeground, background);
      const actual = ratio(compositedForeground, background);
      const fontSize = Number.parseFloat(style.fontSize);
      const bold =
        style.fontWeight === "bold" || Number(style.fontWeight) >= 700;
      const large = fontSize >= 24 || (fontSize >= 18.666 && bold);
      const required = large ? 3 : 4.5;
      checked += 1;
      if (element.getRootNode() instanceof ShadowRoot) {
        checkedInShadow += 1;
      }
      if (actual + 0.001 < required) {
        failures.push({
          text: text.slice(0, 120),
          element: describe(element),
          foreground: `rgba(${foreground.map((value) => Math.round(value * 100) / 100).join(", ")})`,
          background: `rgba(${background.map((value) => Math.round(value * 100) / 100).join(", ")})`,
          ratio: Math.round(actual * 100) / 100,
          fontSize: style.fontSize,
          required,
        });
      }
    }
    return { failures, checked, checkedInShadow };
  });
}

async function expectWcagAa(
  page: Page,
  screen: string,
  theme: string,
  options: { minChecked?: number; requireShadow?: boolean } = {},
): Promise<void> {
  const audit = await auditVisibleTextContrast(page);
  expect(
    audit.failures,
    `${screen} (${theme}) WCAG AA failures:\n${JSON.stringify(audit.failures, null, 2)}`,
  ).toEqual([]);
  expect(
    audit.checked,
    `${screen} (${theme}) must audit a meaningful number of visible text nodes`,
  ).toBeGreaterThanOrEqual(options.minChecked ?? 8);
  if (options.requireShadow) {
    expect(
      audit.checkedInShadow,
      `${screen} (${theme}) must audit text inside open shadow roots`,
    ).toBeGreaterThan(0);
  }
}

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

test("Stage 3 PR 21: sidebar width/collapse/theme/locale persist in the DB and restore in a fresh browser context", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  server = await startE2EServer();
  const adminJar = await bootstrapAdmin(server);

  const workspaceRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Preferences E2E WS", timezone: "Asia/Tokyo" },
    },
  );
  expect(workspaceRes.status).toBe(201);
  const workspaceId = workspaceRes.data.workspace.id;
  const projectRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Preferences Project", visibility: "workspace", kind: "general" },
    },
  );
  expect(projectRes.status).toBe(201);
  const projectId = projectRes.data.project.id;
  await createTask(server, adminJar, projectId, {
    title: "Preference persistence task",
    dueOn: "2026-12-10",
  });

  const firstContext = await browser.newContext();
  const firstPage = await firstContext.newPage();
  const firstHealth = await attachHealthListeners(firstPage);
  let persistedWidth = 0;
  try {
    await signIn(
      firstPage,
      server.baseURL,
      ADMIN_EMAIL,
      ADMIN_PASSWORD,
      firstHealth,
    );
    await selectWorkspaceAndProject(
      firstPage,
      workspaceId,
      projectId,
      firstHealth,
    );

    const handle = firstPage.locator("[data-sidebar-resize-handle]");
    await expect(handle).toBeVisible();
    await expect
      .poll(async () => {
        const rect = await handle.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return { width: box.width, height: box.height };
        });
        return rect.width > 0 && rect.height > 0;
      })
      .toBe(true);
    const box = await handle.boundingBox();
    expect(box).not.toBeNull();
    await firstPage.mouse.move(
      box!.x + box!.width / 2,
      box!.y + box!.height / 2,
    );
    await firstPage.mouse.down();
    await firstPage.mouse.move(
      box!.x + box!.width / 2 + 64,
      box!.y + box!.height / 2,
      { steps: 8 },
    );
    await firstPage.mouse.up();

    const draggedWidth = Number(
      await firstPage.locator("html").getAttribute("data-sidebar-width"),
    );
    expect(draggedWidth).toBeGreaterThan(240);
    expect(draggedWidth).toBeLessThanOrEqual(420);

    await handle.focus();
    await firstPage.keyboard.press("ArrowRight");
    const keyboardWidth = Number(
      await firstPage.locator("html").getAttribute("data-sidebar-width"),
    );
    persistedWidth = keyboardWidth;
    expect(keyboardWidth).toBe(Math.min(420, draggedWidth + 16));

    await toggleSidebarTheme(firstPage);
    await expect(firstPage.locator("html")).toHaveAttribute(
      "data-theme",
      "dark",
    );

    await firstPage.locator('[data-nav-view="settings"]').click();
    await firstPage.locator('[data-settings-category="profile"]').click();
    await firstPage.locator("[data-locale-toggle]").click();
    await expect(firstPage.locator("html")).toHaveAttribute("lang", "ja");
    await firstPage.locator('[data-nav-view="list"]').click();

    await firstPage.locator("[data-sidebar-toggle]").click();
    await expect(
      firstPage.locator("[data-sidebar-toggle]"),
    ).toHaveAttribute("aria-expanded", "false");
    await expect(
      firstPage.locator("[data-nav-view='home']"),
    ).toHaveAccessibleName("ホーム");
    await expect(
      firstPage.locator("[data-nav-view='my-tasks']"),
    ).toHaveAccessibleName("自分のタスク");

    await waitForPreferences(server.baseURL, adminJar, {
      theme: "dark",
      sidebarWidth: keyboardWidth,
      sidebarCollapsed: true,
      locale: "ja",
    });

    // Japanese rendering must not fall back to English labels.
    const navTexts = await firstPage
      .locator("[data-nav-view]")
      .evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label") ?? node.textContent));
    expect(navTexts).toEqual(
      expect.arrayContaining([
        "ホーム",
        "自分のタスク",
        "受信トレイ",
        "ゴミ箱",
        "一覧",
        "ボード",
        "タイムライン",
        "カレンダー",
        "ダッシュボード",
        "ノート",
        "設定",
      ]),
    );
    expect(navTexts.join(" ")).not.toMatch(
      /My tasks|Inbox|Trash|Dashboard|Settings/,
    );
    await assertCleanHealth(firstPage, firstHealth);
  } finally {
    await firstContext.close();
  }

  const freshContext = await browser.newContext();
  const freshPage = await freshContext.newPage();
  const freshHealth = await attachHealthListeners(freshPage);
  try {
    await freshPage.goto(server.baseURL);
    const storageBefore = await freshPage.evaluate(() => ({
      theme: localStorage.getItem("prood-theme"),
      width: localStorage.getItem("prood-sidebar-width"),
      collapsed: localStorage.getItem("prood-sidebar-collapsed"),
      locale: localStorage.getItem("prood-locale"),
    }));
    expect(storageBefore).toEqual({
      theme: null,
      width: null,
      collapsed: null,
      locale: null,
    });

    // Let the sidebar refresh while the user is navigating the account popup.
    const favorited = await api(server.baseURL, `/api/v1/workspaces/${workspaceId}/me/favorites`, {
      method: "PUT", jar: adminJar, json: { targetType: "project", targetId: projectId },
    });
    expect(favorited.status).toBe(200);
    let releaseFavorites!: () => void;
    const favoritesReady = new Promise<void>(resolve => { releaseFavorites = resolve; });
    await freshPage.route("**/me/favorites", async route => {
      await favoritesReady;
      await route.continue();
    });
    await freshPage.fill('input[type="email"]', ADMIN_EMAIL);
    await freshPage.fill('input[type="password"]', ADMIN_PASSWORD);
    await freshPage.click('button[type="submit"]');
    await expect(freshPage.locator("[data-nav-view='list']")).toBeVisible();
    freshHealth.consoleErrors.length = 0;

    await expect(freshPage.locator("html")).toHaveAttribute(
      "data-theme",
      "dark",
    );
    await expect(freshPage.locator("html")).toHaveAttribute("lang", "ja");
    await expect(freshPage.locator("html")).toHaveAttribute(
      "data-sidebar-width",
      String(persistedWidth),
    );
    await expect(
      freshPage.locator("[data-sidebar-toggle]"),
    ).toHaveAttribute("aria-expanded", "false");
    await expect(
      freshPage.locator(".prood-workspace-layout"),
    ).toHaveAttribute("data-sidebar-collapsed", "true");
    await expect(
      freshPage.locator("[data-nav-view='home']"),
    ).toHaveAccessibleName("ホーム");

    // Every workspace destination stays accessible without first expanding the sidebar.
    for (const view of ["home", "my-tasks", "inbox", "portfolios", "trash", "settings"]) {
      const button = freshPage.locator(`[data-nav-view="${view}"]`);
      await expect(button).toBeVisible();
      await expect(button).toHaveAccessibleName(/\S/);
      await expect(button.locator("svg")).toBeVisible();
    }
    await freshPage.locator('[data-nav-view="my-tasks"]').press("Enter");
    await expect(freshPage.locator('[data-nav-view="my-tasks"]')).toHaveAttribute("aria-current", "page");
    await expect(freshPage.getByRole("heading", { name: "自分のタスク" })).toBeVisible();
    // Empty groups are omitted. The due filter remains available with no assigned tasks.
    const noDue = freshPage.getByRole("button", { name: "期限なし", exact: true });
    await noDue.press("Enter");
    await expect(noDue).toHaveAttribute("aria-pressed", "true");
    await expect(freshPage.locator("[data-workbench-empty]")).toBeVisible();
    await expect(freshPage.locator("[data-sidebar-toggle]")).toHaveAttribute("aria-expanded", "false");

    const account = freshPage.locator("[data-sidebar-account-toggle]");
    const menu = freshPage.locator("[data-sidebar-account-menu]");
    await account.press("Enter");
    await expect(menu).toBeVisible();
    await freshPage.keyboard.press("ArrowDown");
    const audit = menu.locator('[data-nav-view="audit"]');
    await expect(audit).toBeFocused();
    releaseFavorites();
    await expect(freshPage.locator('[data-sidebar-rail-open="favorites"]')).toBeVisible();
    await expect(audit).toBeFocused();
    await expect(menu.locator("[data-sidebar-signout]")).toBeVisible();
    await freshPage.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(account).toBeFocused();

    const switcher = freshPage.locator('[data-sidebar-rail-open="projects"]');
    await switcher.click();
    await freshPage.locator(`[data-project-id="${projectId}"]`).click();
    await expect(switcher).toHaveAttribute("aria-expanded", "false");
    await expect(freshPage.locator('[data-nav-view="list"]')).toBeVisible();
    await expect(freshPage.locator("[data-sidebar-toggle]")).toHaveAttribute("aria-expanded", "false");

    // Expanding proves the persisted width is applied as the real grid column.
    await freshPage.locator("[data-sidebar-toggle]").click();
    await expect(
      freshPage.locator("[data-sidebar-toggle]"),
    ).toHaveAttribute("aria-expanded", "true");
    await expect
      .poll(async () => {
        const width = await freshPage
          .locator("aside.prood-sidebar")
          .evaluate((node) => node.getBoundingClientRect().width);
        return Math.round(width);
      })
      .toBe(persistedWidth);

    // At minimum width the icon-only add action must leave the Japanese heading intact.
    await freshPage.locator("[data-sidebar-resize-handle]").press("Home");
    await expect(freshPage.locator("html")).toHaveAttribute("data-sidebar-width", "180");
    const projects = freshPage.locator('[data-sidebar-section-toggle="projects"]');
    await expect(projects).toContainText("プロジェクト");
    expect(await projects.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const add = freshPage.locator("[data-toggle-new-project]");
    await expect(add).toHaveAccessibleName("新しいプロジェクト");
    await expect(add).not.toContainText("新しいプロジェクト");
    await projects.click();
    await expect(projects).toHaveAttribute("aria-expanded", "false");
    await expect(freshPage.locator(`[data-project-id="${projectId}"]`)).toBeHidden();
    await freshPage.reload();
    await expect(projects).toHaveAttribute("aria-expanded", "false");
    await projects.press("Enter");
    await expect(freshPage.locator(`[data-project-id="${projectId}"]`)).toBeVisible();

    // The form must escape the narrow sidebar and remain operable at phone width.
    const dialog = freshPage.locator("[data-new-project-dialog]");
    const name = dialog.locator("[data-new-project-name]");
    await add.click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleName("新しいプロジェクト");
    await expect(name).toBeFocused();
    await name.fill("編集テスト");
    await name.dispatchEvent("compositionstart");
    await name.press("Enter");
    await name.dispatchEvent("compositionend");
    await expect(name).toHaveValue("編集テスト");
    await name.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
    await freshPage.setViewportSize({ width: 360, height: 640 });
    await freshPage.locator("[data-mobile-menu]").click();
    await add.click();
    await expect(name).toHaveValue("");
    await expect(dialog.locator("[data-new-project-submit]")).toHaveText("作成");
    await expect(dialog.locator("[data-new-project-cancel]")).toHaveText("キャンセル");
    expect(await dialog.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && node.scrollWidth <= node.clientWidth;
    })).toBe(true);
    for (const action of ["submit", "cancel"]) {
      const lines = await dialog.locator(`[data-new-project-${action}]`).evaluate(button => {
        const text = document.createRange();
        text.selectNodeContents(button);
        return text.getClientRects().length;
      });
      expect(lines).toBe(1);
    }
    await dialog.locator("[data-new-project-cancel]").click();
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
    await freshPage.keyboard.press("Escape");
    await expect(freshPage.locator("[data-mobile-menu]")).toBeFocused();

    // Enter commits when composition has ended, including from a collapsed sidebar.
    await freshPage.setViewportSize({ width: 1280, height: 800 });
    await freshPage.locator("[data-sidebar-toggle]").click();
    await freshPage.locator("[data-quick-create]").click();
    await freshPage.locator('[data-quick-kind="project"]').click();
    await name.fill("非公開プロジェクト");
    await dialog.locator("[data-new-project-visibility]").selectOption("private");
    await name.press("Enter");
    await expect(dialog).toBeHidden();
    const created = freshPage.locator("[data-project-id]", { hasText: "非公開プロジェクト" });
    await expect(created).toHaveCount(1);
    await switcher.click();
    await expect(created.getByRole("img", { name: "非公開" })).toBeVisible();

    await assertCleanHealth(freshPage, freshHealth);
  } finally {
    await freshContext.close();
  }
});

test("Stage 3 PR 21: custom view tabs add/rename/reorder/default and viewer read-only access", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  server = await startE2EServer();
  const adminJar = await bootstrapAdmin(server);

  const workspaceRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "View Tabs E2E WS", timezone: "Asia/Tokyo" },
    },
  );
  expect(workspaceRes.status).toBe(201);
  const workspaceId = workspaceRes.data.workspace.id;
  const projectRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "View Tabs Project", visibility: "workspace", kind: "general" },
    },
  );
  expect(projectRes.status).toBe(201);
  const projectId = projectRes.data.project.id;
  await createTask(server, adminJar, projectId, {
    title: "Tab filter task",
    dueOn: "2026-12-12",
  });
  await inviteUser(server, adminJar, workspaceId, VIEWER_EMAIL, "viewer");

  const adminContext = await browser.newContext();
  const adminPage = await adminContext.newPage();
  const adminHealth = await attachHealthListeners(adminPage);
  let renamedFirstId = "";
  let secondId = "";
  try {
    await signIn(
      adminPage,
      server.baseURL,
      ADMIN_EMAIL,
      ADMIN_PASSWORD,
      adminHealth,
    );
    await selectWorkspaceAndProject(
      adminPage,
      workspaceId,
      projectId,
      adminHealth,
    );
    await expect(adminPage.locator("[data-project-view-tabs]")).toBeVisible();

    // Create a Board tab that snapshots the active incomplete filter.
    await adminPage.click('[data-list-tool="filter"]');
    await adminPage.click("[data-filter-add]");
    await adminPage.click('[data-filter-choice="completion"]');
    await adminPage
      .locator('[data-task-filter="completion"]')
      .selectOption("incomplete");
    await adminPage.click('[data-list-apply]');
    await expect(adminPage).toHaveURL(/completion=incomplete/);
    await expect(
      adminPage.locator("[data-list-toolbar]"),
    ).toBeVisible();

    await adminPage.locator("[data-add-view-tab]").click();
    await adminPage
      .locator("[data-view-tab-name-input]")
      .fill("Board focus");
    await adminPage
      .locator("[data-view-tab-kind-select]")
      .selectOption("board");
    await expect(
      adminPage.locator("[data-view-tab-save-filters]"),
    ).toBeChecked();
    await adminPage.locator("[data-view-tab-submit]").click();
    await expect(
      adminPage.locator("[data-custom-view-tab]"),
    ).toHaveCount(1);

    const firstId = await adminPage
      .locator("[data-custom-view-tab]")
      .first()
      .getAttribute("data-custom-view-tab");
    expect(firstId).toBeTruthy();

    // Create a Timeline tab without filters.
    await adminPage.locator("[data-add-view-tab]").click();
    await adminPage
      .locator("[data-view-tab-name-input]")
      .fill("Timeline plan");
    await adminPage
      .locator("[data-view-tab-kind-select]")
      .selectOption("timeline");
    await adminPage.locator("[data-view-tab-save-filters]").uncheck();
    await adminPage.locator("[data-view-tab-submit]").click();
    await expect(
      adminPage.locator("[data-custom-view-tab]"),
    ).toHaveCount(2);
    secondId = (
      await adminPage
        .locator("[data-custom-view-tab]")
        .nth(1)
        .getAttribute("data-custom-view-tab")
    )!;
    expect(secondId).toBeTruthy();

    // Rename the first tab.
    await adminPage.locator(`[data-tab-options="${firstId}"]`).click();
    await adminPage
      .locator(`[data-rename-view-tab="${firstId}"]`)
      .click();
    const renameInput = adminPage.locator(
      `[data-rename-view-tab-input="${firstId}"]`,
    );
    await renameInput.fill("Board command");
    await adminPage
      .locator(`[data-rename-view-tab-form="${firstId}"]`)
      .locator('button[type="submit"]')
      .click();
    await expect(
      adminPage.locator(`[data-custom-view-tab="${firstId}"]`),
    ).toHaveText("Board command");
    renamedFirstId = firstId!;

    // Reorder using the arrow buttons and persist [Timeline, Board].
    await adminPage.locator(`[data-tab-options="${renamedFirstId}"]`).click();
    await adminPage
      .locator(`[data-move-view-tab-right="${renamedFirstId}"]`)
      .click();
    await expect
      .poll(async () =>
        adminPage
          .locator("[data-custom-view-tab]")
          .evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute("data-custom-view-tab")),
          ),
      )
      .toEqual([secondId, renamedFirstId]);

    // Make the Timeline tab default.
    await adminPage.locator(`[data-tab-options="${secondId}"]`).click();
    await adminPage
      .locator(`[data-default-view-tab="${secondId}"]`)
      .click();
    await expect(
      adminPage
        .locator(
          `[data-custom-view-tab="${secondId}"]`,
        )
        .locator("xpath=..")
        .locator("[data-view-tab-default-badge]"),
    ).toHaveText("Default");
    await expect(
      adminPage.locator(`[data-default-view-tab="${secondId}"]`),
    ).toBeDisabled();
    await expect(
      adminPage.locator(`[data-default-view-tab="${renamedFirstId}"]`),
    ).toBeEnabled();

    // Re-open without an explicit view so the default tab auto-applies.
    await adminPage.goto(
      `${server.baseURL}/?workspace=${workspaceId}&project=${projectId}`,
    );
    await expect(adminPage.locator("[data-project-view-tabs]")).toBeVisible();
    await expect(
      adminPage.locator(`button[data-active-custom-tab="${secondId}"]`),
    ).toBeVisible();
    await expect(
      adminPage.locator("[data-nav-view='timeline']"),
    ).toHaveAttribute("aria-current", "page");
    await expect(adminPage.locator("[data-schedule-view='timeline']")).toBeVisible();
    const orderAfterReload = await adminPage
      .locator("[data-custom-view-tab]")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-custom-view-tab")),
      );
    expect(orderAfterReload).toEqual([secondId, renamedFirstId]);
    await expect(
      adminPage.locator(`[data-custom-view-tab="${renamedFirstId}"]`),
    ).toHaveText("Board command");
    await expect(
      adminPage.locator("[data-view-tab-default-badge]"),
    ).toHaveText("Default");

    await adminPage.reload();
    await expect(adminPage.locator("[data-project-view-tabs]")).toBeVisible();
    await expect(
      adminPage.locator(`button[data-active-custom-tab="${secondId}"]`),
    ).toBeVisible();
    await expect(
      adminPage.locator("[data-nav-view='timeline']"),
    ).toHaveAttribute("aria-current", "page");
    expect(
      await adminPage
        .locator("[data-custom-view-tab]")
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-custom-view-tab")),
        ),
    ).toEqual([secondId, renamedFirstId]);
    await expect(
      adminPage.locator("[data-view-tab-default-badge]"),
    ).toHaveText("Default");

    await assertCleanHealth(adminPage, adminHealth);
    adminHealth.consoleErrors.length = 0;
  } finally {
    await adminContext.close();
  }

  const viewerContext = await browser.newContext();
  const viewerPage = await viewerContext.newPage();
  const viewerHealth = await attachHealthListeners(viewerPage);
  try {
    await viewerPage.goto(server.baseURL);
    await viewerPage.fill('input[type="email"]', VIEWER_EMAIL);
    await viewerPage.fill('input[type="password"]', USER_PASSWORD);
    await viewerPage.click('button[type="submit"]');
    await expect(viewerPage.locator("[data-nav-view='list']")).toBeVisible();
    viewerHealth.consoleErrors.length = 0;
    await selectWorkspaceAndProject(
      viewerPage,
      workspaceId,
      projectId,
      viewerHealth,
    );

    await expect(
      viewerPage.locator("[data-custom-view-tab]"),
    ).toHaveCount(2);
    await expect(viewerPage.locator("[data-add-view-tab]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-view-tab-actions]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-rename-view-tab]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-delete-view-tab]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-default-view-tab]")).toHaveCount(0);

    await viewerPage
      .locator(`[data-custom-view-tab="${secondId}"]`)
      .click();
    await expect(
      viewerPage.locator(`button[data-active-custom-tab="${secondId}"]`),
    ).toBeVisible();
    await expect(viewerPage.locator("[data-schedule-view='timeline']")).toBeVisible();

    await viewerPage
      .locator(`[data-custom-view-tab="${renamedFirstId}"]`)
      .click();
    await expect(
      viewerPage.locator(`button[data-active-custom-tab="${renamedFirstId}"]`),
    ).toBeVisible();
    await expect(viewerPage.locator(".prood-board")).toBeVisible();

    await assertCleanHealth(viewerPage, viewerHealth);
  } finally {
    await viewerContext.close();
  }
});

test("Stage 3 PR 21: real-browser WCAG AA audit across all screens in light/dark plus typography, non-color cues and CSP", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const clock = defaultWorkspaceClock();
  server = await startE2EServer({ now: clock.now });
  const adminJar = await bootstrapAdmin(server);

  const workspaceRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "WCAG E2E WS", timezone: "Asia/Tokyo" },
    },
  );
  expect(workspaceRes.status).toBe(201);
  const workspaceId = workspaceRes.data.workspace.id;
  const projectRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "WCAG Project", visibility: "workspace", kind: "general" },
    },
  );
  expect(projectRes.status).toBe(201);
  const projectId = projectRes.data.project.id;

  const mainTask = await createTask(server, adminJar, projectId, {
    title: "Ship accessible workbench",
    description: "Contrast, focus and typography.",
    startOn: `${clock.today.slice(0, 7)}-02`,
    dueOn: `${clock.today.slice(0, 7)}-08`,
  });
  await createTask(server, adminJar, projectId, {
    title: "Review approval badge",
    startOn: `${clock.today.slice(0, 7)}-03`,
    dueOn: `${clock.today.slice(0, 7)}-05`,
  });
  await createTask(server, adminJar, projectId, {
    title: "Audit dark palette",
    dueOn: `${clock.today.slice(0, 7)}-03`,
  });
  await createNoteWithCodeBlock(
    server.baseURL,
    adminJar,
    workspaceId,
    projectId,
  );
  const defaultTabId = await createDefaultBoardTab(
    server.baseURL,
    adminJar,
    projectId,
    "Accessible board",
  );

  const memberJar = await inviteUser(
    server,
    adminJar,
    workspaceId,
    MEMBER_EMAIL,
    "member",
  );
  const approvalRes = await api<TaskApprovalResponse>(
    server.baseURL,
    `/api/v1/tasks/${mainTask.id}/approvals`,
    {
      method: "POST",
      jar: memberJar,
      json: { note: "Please review for WCAG AA." },
    },
  );
  expect([200, 201]).toContain(approvalRes.status);

  const context = await browser.newContext();
  const page = await context.newPage();
  const health = await attachHealthListeners(page);
  try {
    await signIn(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, health);
    await selectWorkspaceAndProject(page, workspaceId, projectId, health);

    async function visit(selector: string, label: string): Promise<void> {
      await page.click(`[data-nav-view="${selector}"]`);
      await expect(
        page.locator(`[data-nav-view="${selector}"]`),
      ).toHaveAttribute("aria-current", "page");
      await page.waitForTimeout(150);
      if (label) {
        // The label is used only for assertion diagnostics.
      }
    }

    async function auditProjectCues(theme: string): Promise<void> {
      const activeNav = page.locator("[data-nav-view][aria-current='page']");
      await expect(activeNav).toHaveCount(1);
      const activeTab = page.locator(
        "[data-builtin-view-tab][aria-selected='true'], [data-custom-view-tab][aria-selected='true']",
      );
      await expect(activeTab).toHaveCount(1);

      const defaultBadge = page.locator("[data-view-tab-default-badge]");
      if (await defaultBadge.count()) {
        await expect(defaultBadge.first()).not.toHaveText("");
        const border = await defaultBadge.first().evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            width: style.borderTopWidth,
            style: style.borderTopStyle,
          };
        });
        expect(border.style).not.toBe("none");
        expect(Number.parseFloat(border.width)).toBeGreaterThan(0);
      }
      const activeProject = page.locator(".prood-project-btn.is-active");
      await expect(activeProject).toHaveCount(1);
      await expect(activeProject.first()).toHaveAttribute(
        "aria-current",
        "true",
      );
      expect(theme).toMatch(/light|dark/);
    }

    async function auditScreens(theme: "light" | "dark"): Promise<void> {
      const label = theme;

      // Home, My tasks, Inbox, Trash are workspace workbench screens.
      for (const [view, marker] of [
        ["home", "[data-workbench-view='home']"],
        ["my-tasks", "[data-workbench-view='my-tasks']"],
        ["inbox", "[data-workbench-view='inbox']"],
        ["trash", "[data-workbench-view='trash']"],
      ] as const) {
        await visit(view, view);
        await expect(page.locator(marker)).toBeVisible();
        await expect(page.locator("[data-workbench-error]")).toHaveCount(0);
        if (view === "home") {
          const approvals = page.locator("[data-workbench-approval]");
          await expect(approvals.first()).toBeVisible();
          const badge = approvals.first().locator("[data-approval-badge]");
          await expect(badge).not.toHaveText("");
          const border = await badge.evaluate((node) => {
            const style = getComputedStyle(node);
            return {
              width: style.borderTopWidth,
              style: style.borderTopStyle,
            };
          });
          expect(border.style).not.toBe("none");
          expect(Number.parseFloat(border.width)).toBeGreaterThan(0);
        }
        await expectWcagAa(page, view, label);
      }

      // Opening the project from the workbench now selects its default board.
      await page.click(`[data-project-id="${projectId}"]`);
      await expect(page.locator(`[data-custom-view-tab="${defaultTabId}"]`)).toHaveAttribute("aria-selected", "true");
      // Explicitly switch to the built-in list for this audit.
      await visit("list", "list");
      await expect(page.locator("[data-list-toolbar]")).toBeVisible();
      await expect(page.locator("[data-task-row]").first()).toBeVisible();
      await expectWcagAa(page, "list", label);
      await auditProjectCues(theme);

      // Board (default custom tab is a board, but navigate through the built-in tab).
      await visit("board", "board");
      await expect(page.locator(".prood-board")).toBeVisible();
      await expectWcagAa(page, "board", label);

      // Timeline.
      await visit("timeline", "timeline");
      await expect(page.locator("[data-schedule-view='timeline']")).toBeVisible();
      await expect(page.locator("[data-timeline-bar]").first()).toBeVisible();
      await expectWcagAa(page, "timeline", label);

      // Calendar.
      await visit("calendar", "calendar");
      await expect(page.locator("[data-schedule-view='calendar']")).toBeVisible();
      await expect(page.locator("[data-calendar-task]").first()).toBeVisible();
      await expectWcagAa(page, "calendar", label);

      // Dashboard.
      await visit("dashboard", "dashboard");
      await expect(page.locator("[data-dashboard-root]")).toBeVisible();
      await expectWcagAa(page, "dashboard", label);

      // Notes with a Nobita code block inside the open shadow root.
      await visit("notes", "notes");
      const firstNote = page.locator("[data-knowledge-note-id]").first();
      await expect(firstNote).toBeVisible();
      await expectWcagAa(page, "note library", label);
      await firstNote.click();
      await expect(page.locator("[data-knowledge-editor]")).toBeVisible();
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const editor = document.querySelector("nobita-editor");
            return Boolean(
              editor?.shadowRoot?.querySelector('.nb-block[data-type="code"]'),
            );
          }),
        )
        .toBe(true);
      await expectWcagAa(page, "notes", label, { requireShadow: true });

      const codeFont = await page.evaluate(() => {
        const editor = document.querySelector("nobita-editor");
        const code = editor?.shadowRoot?.querySelector(
          '.nb-block[data-type="code"] .nb-text',
        );
        return code ? getComputedStyle(code).fontFamily : "";
      });
      expect(codeFont.toLowerCase()).toMatch(/mono|menlo|consolas/);

      // Task pane over the list.
      await visit("list", "list");
      const taskRow = page.locator(`[data-task-row="${mainTask.id}"]`);
      await taskRow.locator("[data-list-open-task]").click();
      await expect(page.locator("aside[data-task-pane]")).toBeVisible();
      await expect(
        page.locator("[data-task-pane-title]"),
      ).toBeVisible();
      await expect(page.locator("aside[data-task-pane]")).toHaveCSS("opacity", "1");
      await expectWcagAa(page, "task-pane", label);
      await page.locator("[data-task-pane-close]").click();

      // Settings.
      await visit("settings", "settings");
      await expect(page.locator(".prood-settings-stack")).toBeVisible();
      await expectWcagAa(page, "settings", label);
      // The inactive categories are hidden, so audit each one after navigation.
      for (const category of ["profile", "approvals", "fields", "templates", "development", "admin", "actions"]) {
        const button = page.locator(`[data-settings-category="${category}"]`);
        await button.click();
        await expect(button).toHaveAttribute("aria-current", "page");
        await expect(page.locator(`#settings-${category}`)).toBeVisible();
        await expectWcagAa(page, `settings-${category}`, label);
      }
    }

    // ---------- Light theme ----------
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await auditScreens("light");

    // Typography: return from Settings through the project default first.
    await page.click(`[data-project-id="${projectId}"]`);
    await expect(page.locator(`[data-custom-view-tab="${defaultTabId}"]`)).toHaveAttribute("aria-selected", "true");
    await visit("list", "list");
    await page.locator("[data-list-row-actions]").first().click();
    const typography = await page.evaluate(() => {
      const body = getComputedStyle(document.body).fontFamily.toLowerCase();
      const key = document.querySelector(
        "[data-list-context-menu] .prood-mono, [data-task-key]",
      );
      const kbd = document.querySelector(".prood-kbd");
      return {
        body,
        key: key ? getComputedStyle(key).fontFamily.toLowerCase() : "",
        kbd: kbd ? getComputedStyle(kbd).fontFamily.toLowerCase() : "",
      };
    });
    await page.keyboard.press("Escape");
    expect(typography.body).not.toMatch(/mono/);
    expect(typography.body).toMatch(/segoe ui|hiragino|noto sans|sans-serif/);
    expect(typography.key).toMatch(/mono|menlo|consolas/);
    expect(typography.kbd).toMatch(/mono|menlo|consolas/);

    // Default tab badge is present and text-backed (not color-only).
    await expect(
      page.locator(`[data-custom-view-tab="${defaultTabId}"]`),
    ).toBeVisible();
    await expect(
      page.locator("[data-view-tab-default-badge]"),
    ).toHaveText("Default");

    // ---------- Dark theme ----------
    await toggleSidebarTheme(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await auditScreens("dark");

    await assertCleanHealth(page, health);
  } finally {
    await context.close();
  }
});
