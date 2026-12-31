import { fixtureWrite } from "../fixture-submission.js";
import { expect, test, type Page } from "@playwright/test";
import { addDaysToIsoDate, formatDateInTimezone } from "@prood/domain";
import type {
  CreateWorkspaceResponse,
  NoteResponse,
  ProjectResponse,
  TaskDto,
  TaskResponse,
} from "@prood/contracts";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  inviteUser,
  MEMBER_EMAIL,
  startE2EServer,
  VIEWER_EMAIL,
  USER_PASSWORD,
  VALID_PNG_BASE64,
  type CookieJar,
  type E2EServer,
} from "./helpers.js";

const VALID_PNG = Buffer.from(VALID_PNG_BASE64, "base64");

interface PageHealth {
  cspViolations: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

async function attachHealth(page: Page): Promise<PageHealth> {
  const health: PageHealth = {
    cspViolations: [],
    consoleErrors: [],
    pageErrors: [],
  };
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as Record<string, unknown>).__stage322Csp = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(
        `${event.violatedDirective} :: ${event.blockedURI || "inline"}`,
      );
    });
  });
  page.on("console", (message) => {
    if (message.type() === "error") health.consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => health.pageErrors.push(String(error)));
  return health;
}

async function readCsp(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      ((window as unknown as Record<string, unknown>).__stage322Csp as
        | string[]
        | undefined) ?? [],
  );
}

async function assertCleanHealth(page: Page, health: PageHealth): Promise<void> {
  const csp = await readCsp(page);
  expect([...csp, ...health.cspViolations], "zero CSP violations").toEqual([]);
  // The 2-tab 409 conflict and the deliberately aborted stale GET are expected
  // network probes; Chromium logs their HTTP/transport failure. Everything else
  // must be a clean console.
  const unexpectedConsoleErrors = health.consoleErrors.filter(
    (message) =>
      !/Failed to load resource: (net::ERR_FAILED|the server responded with a status of 409)/.test(
        message,
      ),
  );
  expect(unexpectedConsoleErrors, "zero unexpected console errors").toEqual([]);
  expect(health.pageErrors, "zero page errors").toEqual([]);
}

async function signInPage(
  page: Page,
  baseURL: string,
  email: string,
  password: string,
  health?: PageHealth,
): Promise<void> {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click('[data-login-form] button[type="submit"]');
  await expect(page.locator("[data-nav-view='list']")).toBeVisible();
  // The pre-auth `/api/v1/me` probe intentionally returns 401.
  if (health) health.consoleErrors.length = 0;
}

async function selectProject(
  page: Page,
  workspaceId: string,
  projectId: string,
  health?: PageHealth,
): Promise<void> {
  await page.locator("[data-workspace-select]").selectOption(workspaceId);
  await page.locator(`[data-project-id="${projectId}"]`).click();
  await expect(page.locator("[data-project-view-tabs]")).toBeVisible();
  if (health) health.consoleErrors.length = 0;
}

async function openSearchPalette(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(page.locator("[data-search-dialog]")).toBeVisible();
  await expect(page.locator("[data-search-input]")).toBeVisible();
}

function docWithTitle(title: string) {  return {
    version: 1 as const,
    id: "stage3-exit-doc",
    title,
    blocks: [
      {
        id: "stage3-exit-block",
        type: "paragraph",
        text: [{ text: `${title} body` }],
        props: {},
        children: [],
      },
    ],
  };
}

test("Stage 3 exit journey: IME-safe search, Nobita conflict/history, attachment proxy isolation, Timeline SSE, daily permission split, and zero CSP errors", async ({
  browser,
}) => {
  test.setTimeout(360_000);
  server = await startE2EServer({ withAuditWorker: true });
  const adminJar = await bootstrapAdmin(server);
  const tz = "Asia/Tokyo";
  const expectedToday = formatDateInTimezone(new Date(), tz);

  const wsRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Stage 3 Exit WS", timezone: tz },
    },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;
  const outsiderJar = await inviteUser(
    server,
    adminJar,
    workspaceId,
    MEMBER_EMAIL,
    "member",
  );
  const viewerJar = await inviteUser(
    server,
    adminJar,
    workspaceId,
    VIEWER_EMAIL,
    "viewer",
  );

  await api(server.baseURL, `/api/v1/workspaces/${workspaceId}/settings`, {
    method: "PATCH",
    jar: adminJar,
    json: {
        expectedUpdatedAt: (await api<{ settings: { updatedAt: string } }>(
          server.baseURL, `/api/v1/workspaces/${workspaceId}/settings`, { jar: adminJar },
        )).data.settings.updatedAt,
        devProjectsEnabled: true, timezone: tz },
  });

  const publicProject = await createProject(
    server,
    adminJar,
    workspaceId,
    "Exit Public",
  );
  const privateProject = await createProject(
    server,
    adminJar,
    workspaceId,
    "Exit Private",
    "private",
  );
  const devProject = await createProject(
    server,
    adminJar,
    workspaceId,
    "Exit Dev",
  );

  // Search dataset: Japanese, NFKC, key exact, deleted, private.
  const japaneseTask = await createTask(
    server,
    adminJar,
    publicProject.id,
    { title: "日本語検索タスク", description: "本文の検索対象" },
  );
  const nfkcTask = await createTask(server, adminJar, publicProject.id, {
    title: "ABC 全角検索タスク",
  });
  const deletedTask = await createTask(server, adminJar, publicProject.id, {
    title: "削除済み検索タスク",
  });
  const privateTask = await createTask(server, adminJar, privateProject.id, {
    title: "秘密の検索タスク",
  });

  const japaneseNoteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: { projectId: publicProject.id, title: "日本語ノート" },
    },
  );
  expect(japaneseNoteRes.status).toBe(201);
  const japaneseNoteId = japaneseNoteRes.data.note.id;

  const devSettings = await api<{ dev: { startStatusId: string | null } }>(
    server.baseURL,
    `/api/v1/projects/${devProject.id}/dev-settings/enable`,
    { method: "POST", jar: adminJar, json: { prefix: "APP" } },
  );
  expect(devSettings.status).toBe(200);
  const devTask = await createTask(server, adminJar, devProject.id, {
    title: "Deployment Key Task",
  });
  expect(devTask.issueKey).toMatch(/^APP-\d+$/);

  const scheduledTask = await createTask(server, adminJar, publicProject.id, {
    title: "Keyboard Schedule",
    startOn: expectedToday,
    dueOn: addDaysToIsoDate(expectedToday, 1),
  });

  await api(server.baseURL, `/api/v1/tasks/${deletedTask.id}?expectedVersion=1`, {
    method: "DELETE",
    jar: adminJar,
  });

  const deletedNoteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: { projectId: publicProject.id, title: "削除済みノート" },
    },
  );
  await api(server.baseURL, `/api/v1/notes/${deletedNoteRes.data.note.id}`, {
    method: "DELETE",
    jar: adminJar,
    json: {},
  });

  // A custom view tab is visible to viewers on readable projects only.
  const customTab = await api<{ tab: { id: string } }>(
    server.baseURL,
    `/api/v1/projects/${publicProject.id}/views`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Exit Ops", viewKind: "timeline" },
    },
  );
  expect(customTab.status).toBe(201);

  // --- Knowledge editor: CSP-safe styles, IME safety, 2-tab 409, history restore ---
  const noteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: {
        projectId: publicProject.id,
        title: "Exit Runbook",
        docJson: JSON.stringify(docWithTitle("Exit Runbook")),
      },
    },
  );
  expect(noteRes.status).toBe(201);
  const sharedNoteId = noteRes.data.note.id;

  const wsNoteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: {
        projectId: null,
        title: "ワークスペース運用メモ",
        docJson: JSON.stringify(docWithTitle("ワークスペース運用メモ")),
      },
    },
  );
  expect(wsNoteRes.status).toBe(201);
  const workspaceNoteId = wsNoteRes.data.note.id;

  const adminCtx = await browser.newContext();
  const tab1 = await adminCtx.newPage();
  const tab2 = await adminCtx.newPage();
  const tab1Health = await attachHealth(tab1);
  const tab2Health = await attachHealth(tab2);

  await signInPage(tab1, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD, tab1Health);
  await selectProject(tab1, workspaceId, publicProject.id, tab1Health);
  await tab1.locator('[data-nav-view="notes"]').click();
  await tab1.locator(`[data-knowledge-note-id="${sharedNoteId}"]`).click();
  await expect(tab1.locator("[data-knowledge-editor]")).toBeVisible();
  await expect(
    tab1.locator(`[data-knowledge-note-id="${sharedNoteId}"]`),
  ).toBeVisible();

  const styleCheck = await tab1.evaluate(() => {
    const editor = document.querySelector("nobita-editor");
    const root = editor?.shadowRoot;
    return {
      hasShadowRoot: Boolean(root),
      styleTags: root ? root.querySelectorAll("style").length : -1,
      adopted: root ? root.adoptedStyleSheets.length : -1,
    };
  });
  expect(styleCheck.hasShadowRoot).toBe(true);
  expect(styleCheck.styleTags).toBe(0);
  expect(styleCheck.adopted).toBeGreaterThan(0);

  await tab2.goto(
    `${server.baseURL}/?workspace=${workspaceId}&project=${publicProject.id}&view=notes`,
  );
  await tab2.locator(`[data-knowledge-note-id="${sharedNoteId}"]`).click();
  await expect(tab2.locator("[data-knowledge-editor]")).toBeVisible();
  await expect(
    tab2.locator(`[data-knowledge-note-id="${sharedNoteId}"]`),
  ).toBeVisible();
  await expect(tab2.locator("[data-knowledge-save]")).toBeEnabled();

  const editorIme = await tab1.evaluate(() => {
    const editor = document.querySelector("nobita-editor") as unknown as {
      focus: () => void;
      shadowRoot: ShadowRoot;
      doc: { blocks: unknown[] };
    };
    editor.focus();
    const body = (editor.shadowRoot.querySelector(".nb-text") ??
      editor.shadowRoot.querySelector(".nb-body")) as HTMLElement;
    const beforeBlocks = editor.doc.blocks.length;
    body.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true, data: "" }),
    );
    body.dispatchEvent(
      new CompositionEvent("compositionupdate", {
        bubbles: true,
        data: "にほんご",
      }),
    );
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enter, "keyCode", { value: 229 });
    Object.defineProperty(enter, "isComposing", { value: true });
    body.dispatchEvent(enter);
    body.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }),
    );
    return { beforeBlocks, afterBlocks: editor.doc.blocks.length };
  });
  expect(editorIme.afterBlocks).toBe(editorIme.beforeBlocks);

  // Tab 1 saves v2.
  await tab1.evaluate(() => {
    const editor = document.querySelector("nobita-editor") as unknown as {
      editor: {
        getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] };
        setDoc: (doc: unknown) => void;
      };
      dispatchEvent: (ev: Event) => boolean;
    };
    const next = { ...editor.editor.getDoc(), title: "Exit Runbook v2" };
    editor.editor.setDoc(next);
    editor.dispatchEvent(
      new CustomEvent("nobita-change", {
        detail: { doc: next, source: "user" },
        bubbles: true,
        composed: true,
      }),
    );
  });
  await tab1.click("[data-knowledge-save]");
  await expect(tab1.locator("[data-knowledge-save-status]")).toContainText("v2");
  await expect(tab2.locator("[data-knowledge-save-status]")).toContainText("v2");
  await expect(tab2.locator("[data-knowledge-save]")).toBeEnabled();

  // Tab 2 holds stale v2 while the server advances to v3, then saves -> 409.
  await tab2.route(`**/api/v1/notes/${sharedNoteId}`, async (route) => {
    if (route.request().method() === "GET") {
      await route.abort();
      return;
    }
    await route.continue();
  });
  const v3 = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/notes/${sharedNoteId}`,
    {
      method: "PATCH",
      jar: adminJar,
      json: { title: "Exit Runbook v3", expectedVersion: 2 },
    },
  );
  expect(v3.status).toBe(200);
  expect(v3.data.note.version).toBe(3);

  await tab2.evaluate(() => {
    const editor = document.querySelector("nobita-editor") as unknown as {
      editor: {
        getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] };
        setDoc: (doc: unknown) => void;
      };
      dispatchEvent: (ev: Event) => boolean;
    };
    const next = { ...editor.editor.getDoc(), title: "Stale Tab 2 Edit" };
    editor.editor.setDoc(next);
    editor.dispatchEvent(
      new CustomEvent("nobita-change", {
        detail: { doc: next, source: "user" },
        bubbles: true,
        composed: true,
      }),
    );
  });
  await tab2.click("[data-knowledge-save]");
  await expect(tab2.locator("[data-knowledge-conflict]")).toBeVisible();
  await tab2.unroute(`**/api/v1/notes/${sharedNoteId}`);

  const unchanged = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/notes/${sharedNoteId}`,
    { jar: adminJar },
  );
  expect(unchanged.data.note.version).toBe(3);
  expect(unchanged.data.note.title).toBe("Exit Runbook v3");

  await tab2.click("[data-knowledge-conflict-history]");
  await expect(tab2.locator("[data-knowledge-revisions]")).toBeVisible();
  await tab2.click('[data-knowledge-restore-version="1"]');
  await expect(tab2.locator("[data-knowledge-save-status]")).toContainText("v4");
  await expect(tab2.locator("[data-knowledge-conflict]")).toHaveCount(0);

  // --- Attachment authorisation proxy: private owner 404 / HTML+SVG rejection ---
  const upload = async (
    filename: string,
    mimeType: string,
    bytes: Buffer,
  ): Promise<Response> => {
    const form = new FormData();
    form.set("workspaceId", workspaceId);
    form.set("ownerType", "task");
    form.set("ownerId", privateTask.id);
    form.set("filename", filename);
    form.set(
      "file",
      new Blob([new Uint8Array(bytes)], { type: mimeType }),
      filename,
    );
    return fetch(`${server!.baseURL}/api/v1/attachments`, fixtureWrite(`${server!.baseURL}/api/v1/attachments`, {
      method: "POST",
      headers: {
        origin: server!.baseURL,
        cookie: adminJar.toHeader(),
        "X-Prood-Upload": "1",
      },
      body: form,
    }));
  };

  const htmlUpload = await upload(
    "evil.png",
    "text/html",
    Buffer.from("<html><script>alert(1)</script></html>"),
  );
  expect(htmlUpload.status).toBe(415);
  const svgUpload = await upload(
    "evil.svg",
    "image/svg+xml",
    Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
  );
  expect(svgUpload.status).toBe(415);

  const pngUpload = await upload("proof.png", "image/png", VALID_PNG);
  expect(pngUpload.status).toBe(201);
  const pngJson = (await pngUpload.json()) as {
    attachment: { id: string };
  };
  const attachmentId = pngJson.attachment.id;
  const outsiderFetch = await fetch(
    `${server.baseURL}/api/v1/attachments/${attachmentId}`,
    { headers: { cookie: outsiderJar.toHeader() } },
  );
  expect(outsiderFetch.status).toBe(404);
  const adminFetch = await fetch(
    `${server.baseURL}/api/v1/attachments/${attachmentId}`,
    { headers: { cookie: adminJar.toHeader() } },
  );
  expect(adminFetch.status).toBe(200);
  expect(adminFetch.headers.get("x-content-type-options")).toBe("nosniff");

  // --- Timeline keyboard resize + SSE mirror ---
  const timelinePage2 = await adminCtx.newPage();
  const timeline2Health = await attachHealth(timelinePage2);

  await tab1.locator('[data-nav-view="timeline"]').click();
  await expect(tab1.locator("[data-schedule-view='timeline']")).toBeVisible();
  await expect(
    tab1.locator(`[data-timeline-bar="${scheduledTask.id}"]`),
  ).toBeVisible();
  await timelinePage2.goto(
    `${server.baseURL}/?workspace=${workspaceId}&project=${publicProject.id}&view=timeline`,
  );
  await expect(
    timelinePage2.locator(`[data-timeline-bar="${scheduledTask.id}"]`),
  ).toBeVisible();

  const bar = tab1.locator(`[data-timeline-bar="${scheduledTask.id}"]`);
  await bar.focus();
  await bar.evaluate((node) => {
    const event = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    Object.defineProperty(event, "keyCode", { value: 229 });
    node.dispatchEvent(event);
  });
  await expect(bar).toHaveAttribute("data-start-on", expectedToday);
  await bar.press("ArrowRight");
  const tomorrow = addDaysToIsoDate(expectedToday, 1);
  await expect(bar).toHaveAttribute("data-start-on", tomorrow);
  await expect(
    timelinePage2.locator(`[data-timeline-bar="${scheduledTask.id}"]`),
  ).toHaveAttribute("data-start-on", tomorrow, { timeout: 10_000 });

  // --- ⌘K cross-entity search: Japanese, NFKC, key exact, IME guard, transitions ---
  await tab1.locator('[data-nav-view="list"]').click();
  await openSearchPalette(tab1);
  const searchInput = tab1.locator("[data-search-input]");
  await searchInput.fill("日本");
  await expect(
    tab1.locator(`[data-search-result-id="${japaneseTask.id}"]`),
  ).toBeVisible();
  await expect(
    tab1.locator(`[data-search-result-id="${japaneseNoteId}"]`),
  ).toBeVisible();
  await expect(
    tab1.locator(`[data-search-result-id="${japaneseTask.id}"]`),
  ).toHaveAttribute("data-entity-type", "task");
  await expect(
    tab1.locator(`[data-search-result-id="${japaneseNoteId}"]`),
  ).toHaveAttribute("data-entity-type", "note");

  // IME composition Enter must not select the highlighted result.
  await tab1.evaluate(() => {
    const input = document.querySelector("[data-search-input]")!;
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    Object.defineProperty(event, "keyCode", { value: 229 });
    input.dispatchEvent(event);
  });
  await expect(tab1.locator("[data-search-dialog]")).toBeVisible();

  await tab1.locator('[data-search-type="note"]').click();
  await expect(
    tab1.locator(`[data-search-result-id="${japaneseTask.id}"]`),
  ).toHaveCount(0);
  await tab1
    .locator(`[data-search-select="${japaneseNoteId}"]`)
    .click();
  await expect(tab1.locator("[data-knowledge-view]")).toBeVisible();
  await expect(
    tab1.locator(`[data-knowledge-note-id="${japaneseNoteId}"]`),
  ).toHaveClass(/is-active/, { timeout: 15_000 });

  await openSearchPalette(tab1);
  await tab1.locator("[data-search-input]").fill("ＡＢＣ");
  await expect(
    tab1.locator(`[data-search-result-id="${nfkcTask.id}"]`),
  ).toBeVisible();
  await tab1.keyboard.press("Escape");
  await expect(tab1.locator("[data-search-dialog]")).not.toBeVisible();

  await openSearchPalette(tab1);
  await tab1.locator("[data-search-input]").fill(devTask.issueKey!);
  const keyResult = tab1.locator(
    `[data-search-result-id="${devTask.id}"]`,
  );
  await expect(keyResult).toHaveAttribute("data-match-kind", "exact_key");
  await keyResult.locator(`[data-search-select="${devTask.id}"]`).click();
  await expect(tab1.locator("[data-task-pane]")).toBeVisible();
  await expect(tab1.locator("[data-task-pane-title]")).toHaveValue(
    "Deployment Key Task",
  );

  await openSearchPalette(tab1);
  await tab1.locator("[data-search-input]").fill("削除済み検索タスク");
  await expect(
    tab1.locator(`[data-search-result-id="${deletedTask.id}"]`),
  ).toHaveCount(0);
  await tab1.keyboard.press("Escape");
  await expect(tab1.locator("[data-search-dialog]")).not.toBeVisible();
  // clears the project scope and opens the workspace Knowledge view with write access.
  await openSearchPalette(tab1);
  await tab1.locator("[data-search-input]").fill("ワークスペース運用メモ");
  const wsNoteResult = tab1.locator(
    `[data-search-result-id="${workspaceNoteId}"]`,
  );
  await expect(wsNoteResult).toBeVisible();
  await wsNoteResult.locator(`[data-search-select="${workspaceNoteId}"]`).click();
  await expect(tab1.locator("[data-knowledge-view]")).toBeVisible();
  await expect(
    tab1.locator(`[data-knowledge-note-id="${workspaceNoteId}"]`),
  ).toBeVisible();
  await expect(tab1.locator("[data-knowledge-save]")).toBeVisible();
  expect(new URL(tab1.url()).searchParams.get("project")).toBeNull();

  // --- Viewer permission split across daily screens, private isolation, custom tab ---
  const viewerCtx = await browser.newContext();
  const viewerPage = await viewerCtx.newPage();
  const viewerHealth = await attachHealth(viewerPage);
  await signInPage(
    viewerPage,
    server.baseURL,
    VIEWER_EMAIL,
    USER_PASSWORD,
    viewerHealth,
  );
  await viewerPage.locator("[data-workspace-select]").selectOption(workspaceId);
  await expect(
    viewerPage.locator(`[data-project-id="${publicProject.id}"]`),
  ).toBeVisible();
  await expect(
    viewerPage.locator(`[data-project-id="${privateProject.id}"]`),
  ).toHaveCount(0);
  await viewerPage.locator(`[data-project-id="${publicProject.id}"]`).click();
  await expect(viewerPage.locator("[data-project-view-tabs]")).toBeVisible();
  await expect(
    viewerPage.locator(`[data-custom-view-tab="${customTab.data.tab.id}"]`),
  ).toBeVisible();

  for (const view of ["home", "my-tasks", "inbox", "trash"] as const) {
    await viewerPage.locator(`[data-nav-view="${view}"]`).click();
    await expect(
      viewerPage.locator(`[data-workbench-view="${view}"]`),
    ).toBeVisible();
  }
  // Trash is a workspace view. Return to the project to open its Notes tab.
  await viewerPage.locator(`[data-project-id="${publicProject.id}"]`).click();
  await viewerPage.locator('[data-nav-view="notes"]').click();
  await expect(viewerPage.locator("[data-knowledge-view]")).toBeVisible();
  await expect(viewerPage.locator("[data-knowledge-create]")).toBeHidden();
  await expect(
    viewerPage.locator(`[data-knowledge-note-id="${japaneseNoteId}"]`),
  ).toBeVisible();
  await viewerPage.locator('[data-nav-view="timeline"]').click();
  await expect(
    viewerPage.locator("[data-schedule-view='timeline']"),
  ).toBeVisible();
  const viewerBody = await viewerPage.locator("body").innerText();
  expect(viewerBody).not.toMatch(/Investment|Budget/i);

  await openSearchPalette(viewerPage);
  await viewerPage.locator("[data-search-input]").fill("秘密");
  await expect(viewerPage.locator("[data-search-result-id]")).toHaveCount(0);
  await expect(viewerPage.locator("[data-search-dialog]")).toBeVisible();
  await viewerPage.keyboard.press("Escape");

  const privateApi = await api(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/search?q=${encodeURIComponent("秘密")}&projectId=${privateProject.id}`,
    { jar: viewerJar },
  );
  expect(privateApi.status).toBe(404);

  // --- Health: zero CSP violations, console errors, page errors ---
  await assertCleanHealth(tab1, tab1Health);
  await assertCleanHealth(tab2, tab2Health);
  await assertCleanHealth(timelinePage2, timeline2Health);
  await assertCleanHealth(viewerPage, viewerHealth);
  await adminCtx.close();
  await viewerCtx.close();
});
