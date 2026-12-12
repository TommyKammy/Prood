import { expect, test } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  inviteUser,
  MEMBER_EMAIL,
  USER_PASSWORD,
  startE2EServer,
  type E2EServer,
} from "./helpers.js";
import type {
  CreateWorkspaceResponse,
  NoteResponse,
  ProjectResponse,
  TaskResponse,
} from "@prood/contracts";

// Valid 1x1 red PNG
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC";

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

async function signInPage(
  page: import("@playwright/test").Page,
  baseURL: string,
  email: string,
  password: string,
): Promise<void> {
  await page.goto(baseURL);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await expect(page.locator("[data-nav-view='notes']")).toBeVisible();
}

test("Nobita Knowledge editor: Constructable Stylesheets CSP=0, IME composition safety, 2-tab 409 conflict & revision restore, external image blocking, same-origin image rendering, and private [[ link isolation", async ({
  browser,
}) => {
  server = await startE2EServer();
  const adminJar = await bootstrapAdmin(server);

  const wsRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    { method: "POST", jar: adminJar, json: { name: "Knowledge E2E WS" } },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;

  // Invite a second member who does NOT have access to the private project.
  await inviteUser(server, adminJar, workspaceId, MEMBER_EMAIL, "member");

  const pubPrjRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Shared Docs", visibility: "workspace", kind: "general" },
    },
  );
  expect(pubPrjRes.status).toBe(201);
  const pubProjectId = pubPrjRes.data.project.id;

  const privPrjRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Top Secret", visibility: "private", kind: "general" },
    },
  );
  expect(privPrjRes.status).toBe(201);
  const privProjectId = privPrjRes.data.project.id;

  const privTaskRes = await api<TaskResponse>(
    server.baseURL,
    `/api/v1/projects/${privProjectId}/tasks`,
    { method: "POST", jar: adminJar, json: { title: "CLASSIFIED_E2E_TASK_XYZ" } },
  );
  expect(privTaskRes.status).toBe(201);
  const privTaskId = privTaskRes.data.task.id;

  // Seed a shared note containing a [[ link to the private task
  const seedNoteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: {
        projectId: pubProjectId,
        title: "Shared Runbook",
        docJson: JSON.stringify({
          version: 1,
          id: "doc_seed",
          title: "Shared Runbook",
          blocks: [
            {
              id: "b_seed_1",
              type: "paragraph",
              text: [
                { text: "Initial body linking " },
                {
                  text: "CLASSIFIED_E2E_TASK_XYZ",
                  marks: {
                    page: { id: privTaskId, title: "CLASSIFIED_E2E_TASK_XYZ" },
                  },
                },
              ],
              props: {},
              children: [],
            },
          ],
        }),
      },
    },
  );
  expect(seedNoteRes.status).toBe(201);
  const sharedNoteId = seedNoteRes.data.note.id;

  // --- Context 1: Admin opens two tabs on the same note ---
  const adminCtx = await browser.newContext();
  const tab1 = await adminCtx.newPage();
  const tab2 = await adminCtx.newPage();

  const cspViolations: string[] = [];
  const externalRequests: string[] = [];

  for (const p of [tab1, tab2]) {
    await p.addInitScript(() => {
      (window as unknown as { __proodCspViolations: string[] }).__proodCspViolations = [];
      document.addEventListener("securitypolicyviolation", (ev) => {
        (window as unknown as { __proodCspViolations: string[] }).__proodCspViolations.push(
          `${ev.violatedDirective}:${ev.blockedURI}`,
        );
      });
    });
    p.on("request", (req) => {
      if (req.url().includes("evil.example")) {
        externalRequests.push(req.url());
      }
    });
  }

  await signInPage(tab1, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await tab1.click(`[data-project-id="${pubProjectId}"]`);
  await tab1.click('[data-nav-view="notes"]');
  await tab1.locator(`[data-knowledge-note-id="${sharedNoteId}"]`).click();
  await expect(tab1.locator("[data-knowledge-editor]")).toBeVisible();
  await expect(
    tab1.locator(`[data-knowledge-note-id="${sharedNoteId}"]`),
  ).toBeVisible();

  // 1. Verify Constructable Stylesheets in real browser: ZERO <style> elements inside <nobita-editor> ShadowRoot!
  const styleCheck = await tab1.evaluate(() => {
    const ed = document.querySelector("nobita-editor");
    const root = ed?.shadowRoot;
    return {
      hasShadowRoot: Boolean(root),
      styleTagCount: root ? root.querySelectorAll("style").length : -1,
      adoptedSheetCount: root ? root.adoptedStyleSheets.length : -1,
    };
  });
  expect(styleCheck.hasShadowRoot).toBe(true);
  expect(styleCheck.styleTagCount).toBe(0);
  expect(styleCheck.adoptedSheetCount).toBeGreaterThan(0);

  // 2. Open Tab 2 to the SAME note (v1) BEFORE Tab 1 saves
  await tab2.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${pubProjectId}&view=notes`);
  await tab2.locator(`[data-knowledge-note-id="${sharedNoteId}"]`).click();
  await expect(tab2.locator("[data-knowledge-editor]")).toBeVisible();
  await expect(
    tab2.locator(`[data-knowledge-note-id="${sharedNoteId}"]`),
  ).toBeVisible();

  // 3. Japanese IME composition guard inside <nobita-editor> ShadowRoot:
  //    Enter/Escape during composition MUST NOT split blocks or trigger shortcuts.
  const imeResult = await tab1.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as unknown as {
      shadowRoot: ShadowRoot;
      doc: { blocks: unknown[] };
      focus: () => void;
    };
    ed.focus();
    const body = (ed.shadowRoot.querySelector(".nb-text") ?? ed.shadowRoot.querySelector(".nb-body")) as HTMLElement;
    const beforeBlocks = ed.doc.blocks.length;
    body.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    body.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "にほんご" }));
    const enterEv = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enterEv, "keyCode", { value: 229 });
    Object.defineProperty(enterEv, "isComposing", { value: true });
    body.dispatchEvent(enterEv);
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(escEv, "keyCode", { value: 229 });
    Object.defineProperty(escEv, "isComposing", { value: true });
    body.dispatchEvent(escEv);
    body.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }));

    // Regression guard (4764593308): IME confirmation Enter inside .nb-title MUST NOT
    // preventDefault or move focus out of the title into the document body!
    const titleEl = ed.shadowRoot.querySelector(".nb-title") as HTMLElement;
    titleEl.focus();
    const titleEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(titleEnter, "keyCode", { value: 229 });
    Object.defineProperty(titleEnter, "isComposing", { value: true });
    titleEl.dispatchEvent(titleEnter);
    const titleFocusKept = ed.shadowRoot.activeElement === titleEl;

    return {
      beforeBlocks,
      afterBlocks: ed.doc.blocks.length,
      titleEnterPrevented: titleEnter.defaultPrevented,
      titleFocusKept,
    };
  });
  expect(imeResult.afterBlocks).toBe(imeResult.beforeBlocks);
  expect(imeResult.titleEnterPrevented).toBe(false);
  expect(imeResult.titleFocusKept).toBe(true);

  // 4. External image paste via BOTH application/x-nobita+json AND text/html is blocked before model insertion!
  await tab1.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as HTMLElement & { focus: () => void };
    ed.focus();
    const target = (ed.shadowRoot!.querySelector(".nb-text") ?? ed.shadowRoot!.querySelector(".nb-body")) as HTMLElement;

    const customPayload = JSON.stringify({
      blocks: [
        {
          id: "ext_b1",
          type: "image",
          text: [],
          props: { src: "https://evil.example/tracker-nobita.png" },
          children: [],
        },
      ],
    });
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", {
      value: {
        files: [],
        getData: (type: string) =>
          type === "application/x-nobita+json"
            ? customPayload
            : type === "text/html"
              ? '<img src="https://evil.example/tracker-html.png" />'
              : "",
      },
    });
    target.dispatchEvent(ev);
  });
  await expect(tab1.locator("[data-knowledge-toast]")).toBeVisible();
  expect(externalRequests).toHaveLength(0);

  // 5. Same-origin image upload via <nobita-editor>.uploadImage renders inline <img class="nb-image">
  //    even with Content-Disposition: attachment and zero CSP violations!
  const uploadedImgUrl = await tab1.evaluate(async (pngB64) => {
    const ed = document.querySelector("nobita-editor") as unknown as {
      uploadImage: (file: File) => Promise<{ src: string }>;
      editor: { setDoc: (doc: unknown) => void; getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] } };
      dispatchEvent: (ev: Event) => boolean;
    };
    const binary = atob(pngB64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], "inline.png", { type: "image/png" });
    const uploaded = await ed.uploadImage(file);
    const current = ed.editor.getDoc();
    const updated = {
      ...current,
      title: "Shared Runbook Tab1 v2",
      blocks: [
        ...current.blocks,
        {
          id: "b_uploaded_img",
          type: "image",
          text: [],
          props: { src: uploaded.src, alt: "inline.png" },
          children: [],
        },
      ],
    };
    ed.editor.setDoc(updated);
    // Notify controller of user edit so Save flushes Tab 1's v2
    ed.dispatchEvent(
      new CustomEvent("nobita-change", {
        detail: { doc: updated, source: "user" },
        bubbles: true,
        composed: true,
      }),
    );
    return uploaded.src;
  }, VALID_PNG_BASE64);
  expect(uploadedImgUrl).toMatch(/^\/api\/v1\/attachments\/att_/);

  // Wait for image inside <nobita-editor> ShadowRoot to decode with naturalWidth > 0
  await expect
    .poll(async () =>
      tab1.evaluate(() => {
        const img = document
          .querySelector("nobita-editor")
          ?.shadowRoot?.querySelector("img.nb-image") as HTMLImageElement | null;
        return img ? img.complete && img.naturalWidth > 0 : false;
      }),
    )
    .toBe(true);

  // Save Tab 1 (v1 -> v2): regression guard (4764698121) — clean Tab 2 MUST live-sync to v2
  // with Tab 1's updated document instead of staying stuck on stale v1!
  await tab1.click("[data-knowledge-save]");
  await expect(tab1.locator("[data-knowledge-save-status]")).toContainText("v2");
  await expect(tab2.locator("[data-knowledge-save-status]")).toContainText("v2");
  await expect
    .poll(async () =>
      tab2.evaluate(
        () =>
          (
            document.querySelector("nobita-editor") as unknown as {
              editor: { getDoc: () => { title: string } };
            }
          ).editor.getDoc().title,
      ),
    )
    .toBe("Shared Runbook Tab1 v2");

  // 6. 2-tab 409 conflict: pause Tab 2's GET refresh for sharedNoteId while another client
  //    advances sharedNoteId v2 -> v3, then Tab 2 (holding stale v2) edits and clicks Save -> 409!
  await tab2.route(`**/api/v1/notes/${sharedNoteId}`, async (route) => {
    if (route.request().method() === "GET") {
      await route.abort();
      return;
    }
    await route.continue();
  });
  const advanceV3 = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/notes/${sharedNoteId}`,
    {
      method: "PATCH",
      jar: adminJar,
      json: { title: "Shared Runbook Tab1 v3", expectedVersion: 2 },
    },
  );
  expect(advanceV3.status).toBe(200);
  expect(advanceV3.data.note.version).toBe(3);

  await tab2.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as unknown as {
      editor: { getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] }; setDoc: (doc: unknown) => void };
      dispatchEvent: (ev: Event) => boolean;
    };
    const current = ed.editor.getDoc();
    const next = {
      ...current,
      title: "Tab 2 Stale Edit",
      blocks: [
        { id: "b_tab2", type: "paragraph", text: [{ text: "Tab 2 conflicting edit" }], props: {}, children: [] },
      ],
    };
    ed.editor.setDoc(next);
    ed.dispatchEvent(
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

  // Verify Tab 1's v3 was NOT overwritten on server
  const checkV3 = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/notes/${sharedNoteId}`,
    { jar: adminJar },
  );
  expect(checkV3.data.note.version).toBe(3);
  expect(checkV3.data.note.title).toBe("Shared Runbook Tab1 v3");

  // From conflict banner, open History and restore v1 -> v4
  await tab2.click("[data-knowledge-conflict-history]");
  await expect(tab2.locator("[data-knowledge-revisions]")).toBeVisible();
  await tab2.click('[data-knowledge-restore-version="1"]');
  await expect(tab2.locator("[data-knowledge-save-status]")).toContainText("v4");
  await expect(tab2.locator("[data-knowledge-conflict]")).toHaveCount(0);

  // 7. Regression guard (4764429845): SSE note.* events and synchronous reparenting of <nobita-editor>
  //    both preserve the live editor instance;
  //    Regression guard (4764429831): switching notes within the 800ms autosave debounce flushes pending edits first!
  await tab2.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as HTMLElement & { editor: unknown };
    (window as unknown as { __proodBeforeEditor: unknown }).__proodBeforeEditor = ed.editor;
  });

  const secondNoteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: { projectId: pubProjectId, title: "Second Runbook" },
    },
  );
  expect(secondNoteRes.status).toBe(201);
  const secondNoteId = secondNoteRes.data.note.id;

  // Wait for SSE `note.created` to populate the sidebar in tab2, and verify editor instance survived!
  await expect(tab2.locator(`[data-knowledge-note-id="${secondNoteId}"]`)).toBeVisible();

  const reparentPreserved = await tab2.evaluate(async () => {
    const ed = document.querySelector("nobita-editor") as HTMLElement & { editor: unknown };
    const beforeInstance = (window as unknown as { __proodBeforeEditor: unknown }).__proodBeforeEditor;
    const survivedSse = ed.editor !== null && ed.editor === beforeInstance;
    const parent = ed.parentElement!;
    // Simulate synchronous shell reparenting (disconnect + immediate reconnect)
    parent.replaceChildren(ed);
    await Promise.resolve();
    return survivedSse && ed.editor !== null && ed.editor === beforeInstance;
  });
  expect(reparentPreserved).toBe(true);

  // Trigger a pending edit on sharedNoteId (v3), then IMMEDIATELY click secondNoteId before 800ms debounce expires!
  await tab2.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as unknown as {
      editor: { getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] }; setDoc: (doc: unknown) => void };
      dispatchEvent: (ev: Event) => boolean;
    };
    const current = ed.editor.getDoc();
    const edited = {
      ...current,
      title: "Flushed Before Switch",
      blocks: [
        ...current.blocks,
        { id: "b_flushed", type: "paragraph", text: [{ text: "Saved before switching notes" }], props: {}, children: [] },
      ],
    };
    ed.editor.setDoc(edited);
    ed.dispatchEvent(
      new CustomEvent("nobita-change", {
        detail: { doc: edited, source: "user" },
        bubbles: true,
        composed: true,
      }),
    );
  });
  await tab2.click(`[data-knowledge-note-id="${secondNoteId}"]`);
  await expect(tab2.locator(`[data-knowledge-note-id="${secondNoteId}"]`)).toHaveClass(/is-active/);

  // Verify the previous note's pending edit WAS flushed to v5 before switching!
  const afterSwitchCheck = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/notes/${sharedNoteId}`,
    { jar: adminJar },
  );
  expect(afterSwitchCheck.data.note.version).toBe(5);
  expect(afterSwitchCheck.data.note.title).toBe("Flushed Before Switch");
  expect(afterSwitchCheck.data.note.docJson).toContain("Saved before switching notes");

  // 8. Regression guard (4764593296): SSE note.updated arriving before PATCH response returns
  //    MUST NOT trigger a false 409 conflict banner or disable Save!
  await tab2.route(`**/api/v1/notes/${secondNoteId}`, async (route) => {
    if (route.request().method() === "PATCH") {
      const response = await route.fetch();
      // Hold the PATCH response briefly so SSE note.updated + GET arrive first
      await new Promise((r) => setTimeout(r, 250));
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await tab2.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as unknown as {
      editor: { getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] }; setDoc: (doc: unknown) => void };
      dispatchEvent: (ev: Event) => boolean;
    };
    const current = ed.editor.getDoc();
    const next = {
      ...current,
      title: "Second Runbook InFlight SSE Safe",
      blocks: [
        { id: "b_sse_race", type: "paragraph", text: [{ text: "No false conflict on own save" }], props: {}, children: [] },
      ],
    };
    ed.editor.setDoc(next);
    ed.dispatchEvent(
      new CustomEvent("nobita-change", {
        detail: { doc: next, source: "user" },
        bubbles: true,
        composed: true,
      }),
    );
  });
  await tab2.click("[data-knowledge-save]");
  await expect(tab2.locator("[data-knowledge-save-status]")).toContainText("v2");
  await expect(tab2.locator("[data-knowledge-conflict]")).toHaveCount(0);
  await expect(tab2.locator("[data-knowledge-save]")).toBeEnabled();
  await tab2.unroute(`**/api/v1/notes/${secondNoteId}`);

  // 9. Regression guard (4764593278): switching shell view (Notes -> List -> Notes) before the
  //    800ms autosave debounce expires MUST flush pending edits instead of losing them on disposal!
  await tab2.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as unknown as {
      editor: { getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] }; setDoc: (doc: unknown) => void };
      dispatchEvent: (ev: Event) => boolean;
    };
    const current = ed.editor.getDoc();
    const next = {
      ...current,
      title: "Second Runbook Saved On View Switch",
      blocks: [
        { id: "b_dispose_flush", type: "paragraph", text: [{ text: "Persisted across view disposal" }], props: {}, children: [] },
      ],
    };
    ed.editor.setDoc(next);
    ed.dispatchEvent(
      new CustomEvent("nobita-change", {
        detail: { doc: next, source: "user" },
        bubbles: true,
        composed: true,
      }),
    );
  });
  await tab2.click('[data-nav-view="list"]');
  await expect(tab2.locator("[data-knowledge-view]")).toHaveCount(0);
  await tab2.click('[data-nav-view="notes"]');
  await tab2.locator(`[data-knowledge-note-id="${secondNoteId}"]`).click();
  await expect(tab2.locator("[data-knowledge-editor]")).toBeVisible();
  await expect(tab2.locator(`[data-knowledge-note-id="${secondNoteId}"]`)).toContainText(
    "Second Runbook Saved On View Switch",
  );
  const afterDisposeCheck = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/notes/${secondNoteId}`,
    { jar: adminJar },
  );
  expect(afterDisposeCheck.data.note.version).toBe(3);
  expect(afterDisposeCheck.data.note.title).toBe("Second Runbook Saved On View Switch");
  expect(afterDisposeCheck.data.note.docJson).toContain("Persisted across view disposal");

  // 10. Regression guard (4764698124): slow GET while switching notes locks the outgoing
  //     editor to readonly AND preserves/flushes even a programmatic mid-GET edit!
  await expect(tab2.locator(`[data-knowledge-note-id="${secondNoteId}"]`)).toHaveClass(/is-active/);
  let releaseSlowGet!: () => void;
  const slowGetGate = new Promise<void>((resolve) => {
    releaseSlowGet = resolve;
  });
  let slowGetEntered!: () => void;
  const slowGetReached = new Promise<void>((resolve) => {
    slowGetEntered = resolve;
  });
  await tab2.route(`**/api/v1/notes/${sharedNoteId}`, async (route) => {
    if (route.request().method() === "GET") {
      slowGetEntered();
      await slowGetGate;
    }
    await route.continue();
  });
  await tab2.click(`[data-knowledge-note-id="${sharedNoteId}"]`);
  await slowGetReached;

  const midGetCheck = await tab2.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as unknown as HTMLElement & {
      editor: { getDoc: () => { version: 1; id: string; title: string; blocks: unknown[] }; setDoc: (doc: unknown) => void };
      dispatchEvent: (ev: Event) => boolean;
    };
    const isReadonlyDuringLoad = ed.hasAttribute("readonly");
    const current = ed.editor.getDoc();
    const midEdit = {
      ...current,
      title: "Second Runbook Mid-GET Edit",
      blocks: [
        { id: "b_midget", type: "paragraph", text: [{ text: "Saved despite slow next-note GET" }], props: {}, children: [] },
      ],
    };
    ed.editor.setDoc(midEdit);
    ed.dispatchEvent(
      new CustomEvent("nobita-change", {
        detail: { doc: midEdit, source: "user" },
        bubbles: true,
        composed: true,
      }),
    );
    return { isReadonlyDuringLoad };
  });
  expect(midGetCheck.isReadonlyDuringLoad).toBe(true);
  releaseSlowGet();
  await expect(tab2.locator(`[data-knowledge-note-id="${sharedNoteId}"]`)).toHaveClass(/is-active/);
  await tab2.unroute(`**/api/v1/notes/${sharedNoteId}`);

  await expect
    .poll(async () => {
      const check = await api<NoteResponse>(
        server!.baseURL,
        `/api/v1/notes/${secondNoteId}`,
        { jar: adminJar },
      );
      return check.data.note.title;
    })
    .toBe("Second Runbook Mid-GET Edit");

  // 11. Regression guard (4764698128): workspace-scoped notes (`projectId: null`) can be
  //     browsed and searched via the Knowledge sidebar scope selector even when a project is active!
  const wsNoteRes = await api<NoteResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    {
      method: "POST",
      jar: adminJar,
      json: { projectId: null, title: "Workspace Handbook" },
    },
  );
  expect(wsNoteRes.status).toBe(201);
  const wsNoteId = wsNoteRes.data.note.id;

  // Under default project scope, workspace-scoped note is excluded
  await expect(tab2.locator(`[data-knowledge-note-id="${wsNoteId}"]`)).toHaveCount(0);
  // Switch to Workspace scope -> workspace-scoped note appears and project notes are excluded
  await tab2.click('[data-knowledge-scope="workspace"]');
  await expect(tab2.locator(`[data-knowledge-note-id="${wsNoteId}"]`)).toBeVisible();
  await expect(tab2.locator(`[data-knowledge-note-id="${sharedNoteId}"]`)).toHaveCount(0);
  // Switch to All scope -> BOTH workspace-scoped and project-scoped notes appear
  await tab2.click('[data-knowledge-scope="all"]');
  await expect(tab2.locator(`[data-knowledge-note-id="${wsNoteId}"]`)).toBeVisible();
  await expect(tab2.locator(`[data-knowledge-note-id="${sharedNoteId}"]`)).toBeVisible();

  // Collect CSP violations across both admin tabs
  for (const p of [tab1, tab2]) {
    const v = await p.evaluate(
      () => (window as unknown as { __proodCspViolations: string[] }).__proodCspViolations ?? [],
    );
    cspViolations.push(...v);
  }
  await adminCtx.close();

  // --- Context 2: Non-viewer Member B opens the shared note -> MUST see "Restricted", NEVER private task title! ---
  const memberCtx = await browser.newContext();
  const memberPage = await memberCtx.newPage();
  await memberPage.addInitScript(() => {
    (window as unknown as { __proodCspViolations: string[] }).__proodCspViolations = [];
    document.addEventListener("securitypolicyviolation", (ev) => {
      (window as unknown as { __proodCspViolations: string[] }).__proodCspViolations.push(
        `${ev.violatedDirective}:${ev.blockedURI}`,
      );
    });
  });
  await signInPage(memberPage, server.baseURL, MEMBER_EMAIL, USER_PASSWORD);
  await memberPage.click(`[data-project-id="${pubProjectId}"]`);
  await memberPage.click('[data-nav-view="notes"]');
  await expect(memberPage.locator(`[data-knowledge-note-id="${sharedNoteId}"]`)).toBeVisible();
  await memberPage.click(`[data-knowledge-note-id="${sharedNoteId}"]`);
  await expect(memberPage.locator("[data-knowledge-editor]")).toBeVisible();

  await expect
    .poll(async () =>
      memberPage.evaluate(() => {
        const ed = document.querySelector("nobita-editor");
        return ed?.shadowRoot?.textContent ?? "";
      }),
    )
    .toContain("Restricted");

  const memberShadowText = await memberPage.evaluate(
    () => document.querySelector("nobita-editor")?.shadowRoot?.textContent ?? "",
  );
  expect(memberShadowText).not.toContain("CLASSIFIED_E2E_TASK_XYZ");

  const memberCsp = await memberPage.evaluate(
    () => (window as unknown as { __proodCspViolations: string[] }).__proodCspViolations ?? [],
  );
  cspViolations.push(...memberCsp);
  await memberCtx.close();

  // Zero CSP violations and zero external tracker requests across the entire E2E run!
  expect(cspViolations).toEqual([]);
  expect(externalRequests).toEqual([]);
});

test("Nobita Knowledge editor: typing '/' opens slash command menu instead of Search and single-key shortcuts do not hijack note editing", async ({
  page,
}) => {
  server = await startE2EServer();
  const adminJar = await bootstrapAdmin(server);

  const wsRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    { method: "POST", jar: adminJar, json: { name: "Slash Command WS" } },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;

  const prjRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Notes Shortcuts", visibility: "workspace", kind: "general" },
    },
  );
  expect(prjRes.status).toBe(201);
  const projectId = prjRes.data.project.id;

  await signInPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.click(`[data-project-id="${projectId}"]`);
  await page.click('[data-nav-view="notes"]');
  await expect(page.locator('[data-knowledge-create="true"]')).toBeVisible();

  // Create a brand-new note via the Notes tab UI
  await page.click('[data-knowledge-create="true"]');
  await expect(page.locator("nobita-editor[data-knowledge-editor]")).toBeVisible();

  // Focus the Shadow DOM editable paragraph inside <nobita-editor>
  const editableBlock = page.locator("nobita-editor .nb-text").first();
  await expect(editableBlock).toBeVisible();
  await editableBlock.click();
  await page.evaluate(() => {
    const ed = document.querySelector("nobita-editor") as
      | (HTMLElement & { focus: () => void })
      | null;
    ed?.focus();
  });

  // Type "/" — must open Nobita's slash command menu and MUST NOT open Prood's global Search dialog
  await page.keyboard.type("/");
  await expect(page.locator("nobita-editor .nb-menu[role='menu']")).toBeVisible();
  await expect(page.locator("[data-search-dialog]")).toHaveCount(0);

  // Dismiss slash menu and type single-key global shortcuts (b/l/d/j/k) — must stay on Notes and insert text
  await page.keyboard.press("Escape");
  await expect(page.locator("nobita-editor .nb-menu[role='menu']")).toHaveCount(0);
  await page.keyboard.press("Backspace");
  await page.keyboard.type("bldjk");

  await expect(page.locator("nobita-editor[data-knowledge-editor]")).toBeVisible();
  await expect(page.locator("[data-search-dialog]")).toHaveCount(0);
  await expect(editableBlock).toContainText("bldjk");

  // Backward selection inside Shadow DOM preserves anchor > focus across Chromium, WebKit, and Firefox
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const ed = document.querySelector("nobita-editor") as unknown as {
          editor: { store: { selection: { anchor: { offset: number }; focus: { offset: number } } | null } };
        };
        const sel = ed?.editor?.store?.selection;
        return sel ? { anchor: sel.anchor.offset, focus: sel.focus.offset } : null;
      }),
    )
    .toEqual({ anchor: 5, focus: 3 });
});

test("Notes library filters, sorts and reopens favorites without losing pending edits", async ({ page }) => {
  server = await startE2EServer();
  const jar = await bootstrapAdmin(server);
  const ws = await api<CreateWorkspaceResponse>(server.baseURL, "/api/v1/workspaces", {
    method: "POST", jar, json: { name: "Library" },
  });
  const workspaceId = ws.data.workspace.id;
  const base = `/api/v1/workspaces/${workspaceId}`;
  const project = await api<ProjectResponse>(server.baseURL, base + "/projects", {
    method: "POST", jar, json: { name: "Design", visibility: "workspace", kind: "general" },
  });
  const projectId = project.data.project.id;
  const seed = async (title: string, scope: string | null) => {
    const res = await api<NoteResponse>(server!.baseURL, base + "/notes", {
      method: "POST", jar, json: { title, projectId: scope },
    });
    expect(res.status).toBe(201);
    return res.data.note.id;
  };
  const alpha = await seed("Alpha", projectId);
  await seed("Zulu", projectId);
  await seed("Handbook", null);
  await signInPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.goto(`${server.baseURL}/?workspace=${workspaceId}&project=${projectId}&view=notes`);
  const cards = page.locator("[data-knowledge-note-id]");
  const star = page.locator(`[data-note-star="${alpha}"]`);
  const back = page.locator("[data-knowledge-back]");
  const input = page.locator("[data-knowledge-search]");
  await expect(cards).toHaveCount(2);
  await expect(page.locator("[data-knowledge-editor]")).toHaveCount(0);
  await page.locator(".prood-note-sort").selectOption("title");
  await expect(cards.first()).toContainText("Alpha");
  await star.click();
  await page.reload();
  await expect(star).toHaveAttribute("aria-pressed", "true");
  await page.locator(".prood-note-section").first().getByRole("button", { name: "Alpha" }).click();
  await expect(back).toBeVisible();
  const block = page.locator("nobita-editor .nb-text").first();
  await block.click();
  await page.keyboard.type("LibraryKeyword");
  await back.click();
  await expect(page.locator(`[data-knowledge-note-id="${alpha}"]`)).toBeFocused();
  const saved = await api<NoteResponse>(server.baseURL, `/api/v1/notes/${alpha}`, { jar });
  expect(saved.data.note.docJson).toContain("LibraryKeyword");
  await input.fill("LibraryKeyword");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("LibraryKeyword");
  await input.fill("NothingHere");
  await expect(page.locator("[data-knowledge-empty]")).toContainText("No matching notes");
  await input.clear();
  await expect(cards).toHaveCount(2);
  await page.locator('[data-knowledge-scope="workspace"]').click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("Handbook");
  await expect(star).toHaveCount(0);
  await page.locator('[data-knowledge-scope="all"]').click();
  await expect(cards).toHaveCount(3);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.locator("[data-knowledge-view]").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.locator(".prood-note-feature button").click();
  await expect(page.locator("[data-knowledge-editor]")).toBeVisible();
  await expect(page.locator(".prood-knowledge-sidebar")).toBeHidden();
  await back.click();
  await expect(cards).toHaveCount(3);
});
