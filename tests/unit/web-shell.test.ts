import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { viewStyles as viewsCss } from "./view-styles.js";
import { Window } from "happy-dom";
import {
  CONTRACT_VERSION,
  type MeResponse,
  type ProjectDevSettingsResponse,
  type ProjectDto,
  type TaskDto,
  type WorkspaceSettingsDto,
} from "@prood/contracts";
import { generateEntityId, type ProjectId, type StatusId, type WorkspaceId } from "@prood/domain";
import {
  applyStoredTheme,
  copyFromTarget,
  createCopyControl,
  createI18n,
  createShellI18n,
  ensureCopyCommandListener,
  extractSignedOAuthQuery,
  getStoredTheme,
  isEditableTarget,
  isImeComposing,
  isSafeRedirectUrl,
  jaMessages,
  ProodLoginFormElement,
  ProodShellElement,
  setTheme,
  shellEnMessages,
  shellJaMessages,
  toggleTheme,
  translateApiError,
  viewsEnMessages,
  viewsJaMessages,
} from "@prood/web";

const mountedShells = new Set<HTMLElement>();

afterEach(() => {
  // Disconnect personal sync and SSE while the test window is still installed.
  for (const shell of mountedShells) shell.remove();
  mountedShells.clear();
  vi.unstubAllGlobals();
});

function sampleProfile(): MeResponse {
  return {
    contractVersion: CONTRACT_VERSION,
    user: {
      id: generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1)),
      email: "alice@example.com",
      displayName: "Alice",
    },
    memberships: [],
  };
}

describe("@prood/web ProodShellElement signOut", () => {
  it("retains authenticated state and surfaces an error when sign-out returns 500 or rejects, then transitions on retry success", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. refreshSession -> 200
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleProfile()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      // 2. signOut -> 500
      .mockResolvedValueOnce(new Response("Server error", { status: 500 }))
      // 3. signOut -> network error
      .mockRejectedValueOnce(new Error("Network down"))
      // 4. signOut -> 200
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    vi.stubGlobal("fetch", fetchMock);

    const shell = new ProodShellElement();
    await shell.refreshSession();
    expect(shell.getAuthState()).toBe("authenticated");
    expect(shell.getSignOutError()).toBe("");

    const firstAttempt = await shell.signOut();
    expect(firstAttempt).toBe(false);
    expect(shell.getAuthState()).toBe("authenticated");
    expect(shell.getSignOutError()).toBe("Unable to sign out. Please try again.");

    const secondAttempt = await shell.signOut();
    expect(secondAttempt).toBe(false);
    expect(shell.getAuthState()).toBe("authenticated");
    expect(shell.getSignOutError()).toBe("Unable to sign out. Please try again.");

    const thirdAttempt = await shell.signOut();
    expect(thirdAttempt).toBe(true);
    expect(shell.getAuthState()).toBe("unauthenticated");
    expect(shell.getSignOutError()).toBe("");
  });

  it("transitions to unauthenticated when sign-out returns 401 (already revoked)", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleProfile()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 401 }));

    vi.stubGlobal("fetch", fetchMock);

    const shell = new ProodShellElement();
    await shell.refreshSession();
    expect(shell.getAuthState()).toBe("authenticated");

    const signedOut = await shell.signOut();
    expect(signedOut).toBe(true);
    expect(shell.getAuthState()).toBe("unauthenticated");
    expect(shell.getSignOutError()).toBe("");
  });
});

describe("@prood/web login & asset paths", () => {
  it("extracts signed OAuth query only when sig and client_id are present", () => {
    expect(extractSignedOAuthQuery("")).toBeUndefined();
    expect(extractSignedOAuthQuery("?tab=list")).toBeUndefined();
    expect(
      extractSignedOAuthQuery("?client_id=c1&scope=openid&sig=abc123&exp=999"),
    ).toBe("client_id=c1&scope=openid&sig=abc123&exp=999");
  });

  it("forwards oauth_query on sign-in and follows Better Auth OAuth redirect", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            redirect: true,
            url: "/oauth/consent?client_id=c1&sig=next",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const redirects: string[] = [];
    const form = new ProodLoginFormElement();
    form.setCredentials("alice@example.com", "secret-pass");
    form.setOAuthContext({
      search: "?client_id=c1&sig=abc123",
      onRedirect: (url) => redirects.push(url),
    });
    await form.submit();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(firstBody).toEqual({
      email: "alice@example.com",
      password: "secret-pass",
      oauth_query: "client_id=c1&sig=abc123",
    });
    expect(redirects).toEqual(["/oauth/consent?client_id=c1&sig=next"]);

    // Ordinary sign-in without OAuth query omits oauth_query
    const normalForm = new ProodLoginFormElement();
    normalForm.setCredentials("alice@example.com", "secret-pass");
    normalForm.setOAuthContext({ search: "", onRedirect: (u) => redirects.push(u) });
    await normalForm.submit();

    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(secondBody).toEqual({
      email: "alice@example.com",
      password: "secret-pass",
    });
    expect(redirects).toHaveLength(1);
  });

  it("uses root-relative shell asset URLs so /oauth/consent loads shell assets", () => {
    const html = readFileSync(
      resolve(process.cwd(), "apps/web/public/index.html"),
      "utf8",
    );
    expect(html).toContain('href="/shell.css"');
    expect(html).toContain('src="/shell.js"');
  });

  it("validates redirect URLs safely and distinguishes expired oauth_query / 500 / 401 on login", async () => {
    expect(isSafeRedirectUrl("/oauth/consent?client_id=c1")).toBe(true);
    expect(isSafeRedirectUrl("https://prood.example/cb")).toBe(true);
    expect(isSafeRedirectUrl("//evil.example/phish")).toBe(false);
    expect(isSafeRedirectUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeRedirectUrl("data:text/html,hi")).toBe(false);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "invalid_signature" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "INVALID_EMAIL_OR_PASSWORD" }), { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const form = new ProodLoginFormElement();
    form.setCredentials("alice@example.com", "pw");

    form.setOAuthContext({ search: "?client_id=c1&sig=expired" });
    await form.submit();
    expect(form.getErrorMessage()).toContain("authorization request has expired");

    await form.submit();
    expect(form.getErrorMessage()).toContain("Server error");

    await form.submit();
    expect(form.getErrorMessage()).toBe("Invalid email or password.");
  });

  it("guards stale refreshSession races and missing oauth_query on submitConsent", async () => {
    let resolveDelayedMe!: (value: Response) => void;
    const delayedMe = new Promise<Response>((resolve) => {
      resolveDelayedMe = resolve;
    });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleProfile()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockReturnValueOnce(delayedMe) // inflight refreshSession started before signOut
      .mockResolvedValueOnce(new Response(null, { status: 200 })); // signOut

    vi.stubGlobal("fetch", fetchMock);

    const shell = new ProodShellElement();
    expect(shell.getAuthState()).toBe("loading");
    await shell.refreshSession();
    expect(shell.getAuthState()).toBe("authenticated");

    const inflightRefresh = shell.refreshSession();
    await shell.signOut();
    expect(shell.getAuthState()).toBe("unauthenticated");

    // Late 200 response from earlier refreshSession must NOT flip state back to authenticated
    resolveDelayedMe(
      new Response(JSON.stringify(sampleProfile()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await inflightRefresh;
    expect(shell.getAuthState()).toBe("unauthenticated");

    // Missing signed oauth_query on consent submit sets explicit error without calling fetch
    vi.stubGlobal("window", { location: { pathname: "/oauth/consent", search: "" } });
    await shell.submitConsent(true);
    expect(shell.getConsentError()).toBe("This authorization request is missing or invalid.");
  });
});

describe("@prood/web i18n error translation & accessible copy control", () => {
  it("translates known API error keys and falls back to error.generic for unknown keys", () => {
    const i18n = createI18n({
      locale: "ja",
      catalogs: {
        ja: {
          "error.prefixAlreadyInUse": "この接頭辞は既に使用中です。",
          "error.generic": "エラーが発生しました。",
        },
      },
    });
    expect(translateApiError(i18n, "error.prefixAlreadyInUse")).toBe(
      "この接頭辞は既に使用中です。",
    );
    expect(translateApiError(i18n, "error.unknownServerCode")).toBe(
      "エラーが発生しました。",
    );
  });

  it("does not reopen timeline sort or move focus after switching projects", async () => {
    const { captureFocusState, restoreFocusState } = await import("../../apps/web/src/realtime.js");
    const doc = new Window().document as unknown as Document;
    vi.stubGlobal("document", doc);
    const timeline = doc.createElement("section");
    timeline.dataset.timelineProject = "a";
    const due = doc.createElement("button");
    due.dataset.timelineSort = "due";
    timeline.append(due);
    doc.body.append(timeline);
    due.focus();
    const saved = captureFocusState(doc.body);
    expect(saved?.timelineSortProject).toBe("a");

    const trigger = doc.createElement("button");
    trigger.dataset.timelineTool = "sort";
    trigger.setAttribute("aria-expanded", "false");
    const open = vi.fn();
    trigger.addEventListener("click", open);
    timeline.dataset.timelineProject = "b";
    timeline.replaceChildren(trigger);
    restoreFocusState(doc.body, saved);
    expect(open).not.toHaveBeenCalled();
    expect(doc.activeElement).not.toBe(trigger);
  });

  it("restores focus after a filtered timeline refresh only within the same project", async () => {
    const { captureFocusState, restoreFocusState } = await import("../../apps/web/src/realtime.js");
    const doc = new Window().document as unknown as Document;
    vi.stubGlobal("document", doc);
    const timeline = doc.createElement("section");
    timeline.dataset.timelineProject = "a";
    doc.body.append(timeline);
    const bar = (id: string) => {
      const node = doc.createElement("button");
      node.id = id;
      node.dataset.timelineBar = id;
      return node;
    };
    const filter = doc.createElement("button");
    filter.dataset.timelineTool = "filter";
    const middle = bar("middle");
    timeline.append(filter, bar("first"), middle, bar("last"));
    middle.focus();
    const saved = captureFocusState(doc.body);
    const next = bar("last");
    timeline.replaceChildren(filter, bar("first"), next);
    restoreFocusState(doc.body, saved);
    expect(doc.activeElement).toBe(next);
    timeline.replaceChildren(filter);
    restoreFocusState(doc.body, saved);
    expect(doc.activeElement).toBe(filter);
    const other = bar("other");
    timeline.dataset.timelineProject = "b";
    timeline.replaceChildren(other);
    restoreFocusState(doc.body, saved);
    expect(doc.activeElement).not.toBe(other);
  });

  it("copies target text via Clipboard API or legacy fallback and updates status live region cleanly", async () => {
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
    vi.stubGlobal("Element", win.Element);

    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const code = doc.createElement("code");
    code.id = "copy-target-1";
    code.textContent = "tsk_01jf8x9z2k3m4n5p6q7r8s9t0v";
    const copyControl = createCopyControl({
      targetId: "copy-target-1",
      buttonText: "Copy ID",
      screenReaderSuffix: "tsk_01jf8x9z2k3m4n5p6q7r8s9t0v",
      copyKind: "id",
    });
    doc.body.append(code, copyControl);

    ensureCopyCommandListener(() => ({ copied: "Copied", failed: "Copy failed" }));

    const btn = copyControl.querySelector("button")!;
    const tip = copyControl.querySelector('[role="status"]')!;

    const firstOk = await copyFromTarget(btn, code, {
      copied: "Copied",
      failed: "Copy failed",
    });
    expect(firstOk).toBe(true);
    expect(writeText).toHaveBeenCalledWith("tsk_01jf8x9z2k3m4n5p6q7r8s9t0v");
    expect(btn.hasAttribute("data-copied")).toBe(true);
    expect(btn.disabled).toBe(false);
    expect(tip.textContent).toBe("Copied");

    // Repeated announcement adds NBSP so screen readers re-announce identical status
    await copyFromTarget(btn, code, { copied: "Copied", failed: "Copy failed" });
    expect(tip.textContent).toBe("Copied\u00A0");

    // Clipboard failure with failed legacyCopy shows failure message without disabling button
    writeText.mockRejectedValueOnce(new Error("Permission denied"));
    const failedOk = await copyFromTarget(btn, code, {
      copied: "Copied",
      failed: "Copy failed",
    });
    expect(failedOk).toBe(false);
    expect(btn.hasAttribute("data-failed")).toBe(true);
    expect(btn.disabled).toBe(false);
    expect(tip.textContent).toBe("Copy failed");
  });
});

async function flushUiTicks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 4000) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function mountMockedShell(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> | Response,
  url = "http://127.0.0.1:3000/",
) {
  vi.resetModules();
  const win = new Window({ url });
  const doc = win.document as unknown as Document;

  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
  vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
  vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
  vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  vi.stubGlobal("CustomEvent", win.CustomEvent);
  vi.stubGlobal("customElements", win.customElements);
  vi.stubGlobal("localStorage", win.localStorage);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input.toString();
    return await fetchImpl(new URL(raw, "http://127.0.0.1:3000").pathname + new URL(raw, "http://127.0.0.1:3000").search, init);
  });

  const web = await import("@prood/web");
  const shell = doc.createElement("prood-shell") as unknown as InstanceType<
    typeof web.ProodShellElement
  >;
  mountedShells.add(shell);
  doc.body.appendChild(shell as unknown as Node);
  return { win, doc, shell };
}

function makeProject(
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  statusId: StatusId,
  name: string,
): ProjectDto {
  const now = "2026-11-28T12:00:00.000Z";
  return {
    id: projectId,
    workspaceId,
    name,
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    visibility: "workspace",
    kind: "general",
    createdAt: now,
    updatedAt: now,
    myRole: "admin",
    devSettings: null,
    statuses: [
      {
        id: statusId,
        projectId,
        name: "To Do",
        category: "todo",
        position: 0,
      },
    ],
  };
}

function makeTask(
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  statusId: StatusId,
  byte: number,
  title: string,
): TaskDto {
  const now = "2026-11-28T12:00:00.000Z";
  return {
    id: generateEntityId("tsk", 1_795_000_000_000 + byte, new Uint8Array(10).fill(byte)),
    version: 1,
    workspaceId,
    projectId,
    effectiveProjectId: projectId,
    title,
    description: "",
    statusId,
    sectionId: null,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    issueKey: null,
    branchName: null,
    parentTaskId: null,
    assigneeId: null,
    createdBy: null,
    startOn: null,
    dueOn: null,
    completedAt: null,
    position: byte,
    sortOrder: `a${byte}`,
    taskKind: "task",
    progress: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function makeMembershipId(byte: number) {
  return generateEntityId("mbr", 1_795_000_000_000 + byte, new Uint8Array(10).fill(byte));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("@prood/web async race regressions", () => {
  it("ignores late task-creation completions after switching projects (4725269036)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));

    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const projectB = makeProject(wksA, projB, statusB, "Project Beta");
    const taskA = makeTask(wksA, projA, statusA, 10, "Existing Alpha Task");
    const lateCreatedInA = makeTask(wksA, projA, statusA, 11, "Late Alpha Task");
    const taskB = makeTask(wksA, projB, statusB, 12, "Existing Beta Task");

    let resolveCreateA!: (res: Response) => void;
    const createADeferred = new Promise<Response>((resolve) => {
      resolveCreateA = resolve;
    });
    let projATaskFetchCount = 0;

    const { win, doc, shell } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(101),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA, projectB] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks` && (init?.method ?? "GET") === "GET") {
        projATaskFetchCount += 1;
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
      }
      if (path === `/api/v1/projects/${projB}/tasks` && (init?.method ?? "GET") === "GET") {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskB] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: path.includes(projA) ? projectA.statuses : projectB.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      if (path === `/api/v1/projects/${projA}/tasks` && init?.method === "POST") {
        return createADeferred;
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.body.textContent?.includes("Existing Alpha Task") ?? false,
      "project A initial task rendered",
    );

    doc.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    const titleInput = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    titleInput.value = "Late Alpha Task";
    titleInput.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-create-task-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    doc.querySelector<HTMLButtonElement>(`[data-project-id="${projB}"]`)!.click();
    await waitForCondition(
      () => doc.body.textContent?.includes("Existing Beta Task") ?? false,
      "switched to project B",
    );

    doc.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    const bTitleInput = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    bTitleInput.value = "Draft in Beta";
    bTitleInput.dispatchEvent(new win.Event("input") as unknown as Event);
    expect(doc.querySelector<HTMLButtonElement>("[data-create-task-submit]")!.disabled).toBe(false);

    resolveCreateA(jsonResponse({ contractVersion: CONTRACT_VERSION, task: lateCreatedInA }, 201));
    await flushUiTicks(8);

    expect(shell.getActiveProjectId()).toBe(projB);
    expect(doc.body.textContent).toContain("Existing Beta Task");
    expect(doc.body.textContent).not.toContain("Late Alpha Task");
    expect(doc.body.textContent).not.toContain("Task created.");
    expect(doc.querySelector<HTMLInputElement>("[data-task-title-input]")!.value).toBe("Draft in Beta");
    expect(projATaskFetchCount).toBe(1);
  });

  it("discards stale workspace-setting responses after switching workspaces (4725269038)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const wksB = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(3));

    let resolveWsASave!: (res: Response) => void;
    const wsASaveDeferred = new Promise<Response>((resolve) => {
      resolveWsASave = resolve;
    });

    const { win, doc, shell } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(102),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
            {
              membershipId: makeMembershipId(103),
              workspaceId: wksB,
              workspaceSlug: "ws-b",
              workspaceName: "WS Beta",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path.endsWith("/projects")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [] });
      }
      if (
        (path === `/api/v1/workspaces/${wksA}/settings` ||
          path === `/api/v1/workspaces/${wksB}/settings`) &&
        (init?.method ?? "GET") === "GET"
      ) {
        const wsId = path.includes(wksA) ? wksA : wksB;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wsId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings` && init?.method === "PATCH") {
        return wsASaveDeferred;
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "settings nav ready",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () => doc.querySelector("[data-ws-dev-toggle]") !== null,
      "workspace A settings loaded",
    );

    const toggleA = doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!;
    toggleA.checked = true;
    doc
      .querySelector<HTMLFormElement>("[data-workspace-settings-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    const wsSelect = doc.querySelector<HTMLSelectElement>("[data-workspace-select]")!;
    wsSelect.value = wksB;
    wsSelect.dispatchEvent(new win.Event("change") as unknown as Event);

    await waitForCondition(
      () =>
        shell.getActiveWorkspaceId() === wksB &&
        doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")?.disabled === false,
      "switched to workspace B settings",
    );
    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.checked).toBe(false);

    resolveWsASave(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        settings: {
          workspaceId: wksA,
          defaultLocale: "en",
          devProjectsEnabled: true,
          timezone: "UTC",
          updatedAt: "2026-11-28T12:01:00.000Z",
        } satisfies WorkspaceSettingsDto,
      }),
    );
    await flushUiTicks(8);

    expect(shell.getActiveWorkspaceId()).toBe(wksB);
    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.checked).toBe(false);
    expect(doc.body.textContent).not.toContain("Settings saved");
  });

  it("invalidates in-flight searches when the search query is cleared (4725269040)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const matchedTask = makeTask(wksA, projA, statusA, 20, "Stale Search Result");

    let resolveSearch!: (res: Response) => void;
    const searchDeferred = new Promise<Response>((resolve) => {
      resolveSearch = resolve;
    });
    let searchCalls = 0;

    const { win, doc, shell } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(101),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      if (path.startsWith(`/api/v1/workspaces/${wksA}/tasks/search`)) {
        searchCalls += 1;
        return searchDeferred;
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => shell.getActiveProjectId() === projA,
      "initial project loaded",
    );

    await shell.openSearch();
    const searchInput = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    searchInput.value = "Stale";
    searchInput.dispatchEvent(new win.Event("input") as unknown as Event);
    await waitForCondition(() => searchCalls === 1, "debounced search started");

    searchInput.value = "";
    searchInput.dispatchEvent(new win.Event("input") as unknown as Event);
    await flushUiTicks(4);

    resolveSearch(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        items: [{ matchKind: "title", task: matchedTask }],
        nextCursor: null,
      }),
    );
    await flushUiTicks(6);

    expect(doc.querySelectorAll("[data-search-result-id]").length).toBe(0);
    expect(doc.querySelector("[data-search-dialog]")?.textContent).toContain(
      "Type a task ID",
    );
  });

  it("cancels pending project mutations when creating and selecting a new project (4725328776)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const projectB = makeProject(wksA, projB, statusB, "Created Beta");
    const taskA = makeTask(wksA, projA, statusA, 10, "Alpha Existing");
    const lateTaskA = makeTask(wksA, projA, statusA, 11, "Late Alpha Task");

    let createdB = false;
    let resolveCreateTaskA!: (res: Response) => void;
    const createTaskADeferred = new Promise<Response>((resolve) => {
      resolveCreateTaskA = resolve;
    });

    const { win, doc, shell } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(110),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects` && (init?.method ?? "GET") === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          projects: createdB ? [projectA, projectB] : [projectA],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/projects` && init?.method === "POST") {
        createdB = true;
        return jsonResponse({ contractVersion: CONTRACT_VERSION, project: projectB }, 201);
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks` && (init?.method ?? "GET") === "GET") {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
      }
      if (path === `/api/v1/projects/${projA}/tasks` && init?.method === "POST") {
        return createTaskADeferred;
      }
      if (path === `/api/v1/projects/${projB}/tasks` && (init?.method ?? "GET") === "GET") {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: path.includes(projA) ? projectA.statuses : projectB.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.body.textContent?.includes("Alpha Existing") ?? false,
      "project A loaded",
    );

    doc.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    const taskInput = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    taskInput.value = "Late Alpha Task";
    taskInput.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-create-task-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    // Create project B while project A task creation is still in flight
    doc.querySelector<HTMLButtonElement>("[data-toggle-new-project]")!.click();
    const newName = doc.querySelector<HTMLInputElement>("[data-new-project-name]")!;
    newName.value = "Created Beta";
    newName.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-new-project-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () =>
        shell.getActiveProjectId() === projB &&
        doc.querySelector("[data-list-add]") !== null,
      "created project B active",
    );
    doc.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    expect(doc.querySelector<HTMLButtonElement>("[data-create-task-submit]")!.disabled).toBe(
      false,
    );

    resolveCreateTaskA(jsonResponse({ contractVersion: CONTRACT_VERSION, task: lateTaskA }, 201));
    await flushUiTicks(6);

    expect(shell.getActiveProjectId()).toBe(projB);
    expect(doc.querySelector<HTMLButtonElement>("[data-create-task-submit]")!.disabled).toBe(
      false,
    );
    expect(doc.body.textContent).not.toContain("Late Alpha Task");
  });

  it("clears previous workspace projects and settings before loading the next workspace (4725311771 / 4725328784)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const wksB = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(7));
    const projectA = makeProject(wksA, projA, statusA, "Workspace A Project");
    const projectB = makeProject(wksB, projB, statusB, "Workspace B Project");

    let resolveWsBProjects!: (res: Response) => void;
    const wsBProjectsDeferred = new Promise<Response>((resolve) => {
      resolveWsBProjects = resolve;
    });

    const { win, doc, shell } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(120),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
            {
              membershipId: makeMembershipId(121),
              workspaceId: wksB,
              workspaceSlug: "ws-b",
              workspaceName: "WS Beta",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksB}/projects`) {
        return wsBProjectsDeferred;
      }
      if (path.endsWith("/settings")) {
        const wsId = path.includes(wksA) ? wksA : wksB;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wsId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: path.includes(projA) ? projectA.statuses : projectB.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector(`[data-project-id="${projA}"]`) !== null,
      "workspace A project rendered",
    );

    const wsSelect = doc.querySelector<HTMLSelectElement>("[data-workspace-select]")!;
    wsSelect.value = wksB;
    wsSelect.dispatchEvent(new win.Event("change") as unknown as Event);
    await flushUiTicks(2);

    // While workspace B is still loading, workspace A's project buttons must already be gone
    expect(shell.getActiveWorkspaceId()).toBe(wksB);
    expect(doc.querySelectorAll("[data-project-id]").length).toBe(0);
    expect(doc.querySelector(`[data-project-id="${projA}"]`)).toBeNull();

    resolveWsBProjects(
      jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectB] }),
    );
    await waitForCondition(
      () => doc.querySelector(`[data-project-id="${projB}"]`) !== null,
      "workspace B project loaded",
    );
  });

  it("displays task-loading failures instead of an empty project state (4725328791)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");

    const { doc } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(130),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            error: {
              code: "INTERNAL_ERROR",
              messageKey: "error.generic",
              message: "Server error",
            },
          },
          500,
        );
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-task-load-error]") !== null,
      "task load error alert rendered",
    );
    expect(doc.querySelector("[data-task-load-error]")!.textContent).toContain(
      "Something went wrong",
    );
    expect(doc.querySelector("[data-task-count]")).toBeNull();
    expect(doc.body.textContent).not.toContain("No tasks yet");
  });

  it("clears cached search query and results when signing out and signing in as another user (4725311777 / 4725328797)", async () => {
    const userA = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const userB = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(9));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const wksB = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(7));
    const projectA = makeProject(wksA, projA, statusA, "Secret Alpha");
    const projectB = makeProject(wksB, projB, statusB, "Beta Workspace");
    const secretTaskA = makeTask(wksA, projA, statusA, 30, "Confidential Payroll Secret");

    let activeUser: "A" | "B" = "A";

    const { win, doc, shell } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        if (activeUser === "A") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: { id: userA, email: "a@example.com", displayName: "User A" },
            memberships: [
              {
                membershipId: makeMembershipId(140),
                workspaceId: wksA,
                workspaceSlug: "ws-a",
                workspaceName: "WS A",
                role: "admin",
              },
            ],
          } satisfies MeResponse);
        }
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userB, email: "b@example.com", displayName: "User B" },
          memberships: [
            {
              membershipId: makeMembershipId(141),
              workspaceId: wksB,
              workspaceSlug: "ws-b",
              workspaceName: "WS B",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === "/api/auth/sign-out" && init?.method === "POST") {
        return new Response(null, { status: 200 });
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksB}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectB] });
      }
      if (path.endsWith("/settings")) {
        const wsId = path.includes(wksA) ? wksA : wksB;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wsId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: path.includes(projA) ? projectA.statuses : projectB.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      if (path.startsWith(`/api/v1/workspaces/${wksA}/tasks/search`)) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          items: [{ matchKind: "text", task: secretTaskA }],
          nextCursor: null,
        });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => shell.getActiveProjectId() === projA,
      "user A loaded",
    );

    await shell.openSearch();
    const inputA = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    inputA.value = "Confidential";
    inputA.dispatchEvent(new win.Event("input") as unknown as Event);
    await waitForCondition(
      () => doc.querySelector(`[data-search-result-id="${secretTaskA.id}"]`) !== null,
      "user A sees confidential search result",
    );

    await shell.signOut();
    activeUser = "B";
    await shell.refreshSession();
    await waitForCondition(
      () => shell.getActiveWorkspaceId() === wksB && shell.getActiveProjectId() === projB,
      "user B loaded",
    );

    await shell.openSearch();
    const inputB = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    expect(inputB.value).toBe("");
    expect(doc.querySelectorAll("[data-search-result-id]").length).toBe(0);
    expect(doc.querySelector("[data-search-dialog]")?.textContent).not.toContain(
      "Confidential Payroll Secret",
    );
  });

  it("ignores Escape already handled by the search dialog so the underlying TaskPane stays open (4747362885)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const taskA = makeTask(wksA, projA, statusA, 41, "Task With Draft");

    const { win, doc, shell } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(145),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
      }
      if (path === `/api/v1/tasks/${taskA.id}`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, task: taskA });
      }
      if (path.endsWith("/members")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, members: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector(`[data-task-row="${taskA.id}"]`) !== null,
      "task row rendered",
    );

    doc.querySelector<HTMLElement>(`[data-task-row="${taskA.id}"]`)!.click();
    await waitForCondition(
      () => doc.querySelector<HTMLInputElement>("[data-task-pane-title]") !== null,
      "task pane opened",
    );

    const titleInput = doc.querySelector<HTMLInputElement>("[data-task-pane-title]")!;
    // Invalid completion keeps this draft local even with automatic saving.
    doc.querySelector<HTMLInputElement>("[data-task-pane-completed-at]")!.value = "invalid";
    titleInput.value = "Unsaved Draft";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    await shell.openSearch();
    const searchDialog = doc.querySelector<HTMLDialogElement>("[data-search-dialog]")!;
    const searchInput = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    expect(searchDialog.hasAttribute("open")).toBe(true);

    // Pressing Escape inside the search dialog closes the dialog, NOT the TaskPane
    searchInput.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    expect(searchDialog.hasAttribute("open")).toBe(false);
    expect(doc.querySelector("[data-task-pane]")).not.toBeNull();
    expect(
      doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value,
    ).toBe("Unsaved Draft");

    expect(doc.querySelector("[data-task-pane-leave-dialog]")).toBeNull();
    doc.querySelector<HTMLButtonElement>("[data-task-pane-close]")!.click();
    await waitForCondition(() => !doc.querySelector<HTMLElement>("[data-task-pane-dirty-bar]")?.hidden, "autosave rejected");
    doc.querySelector<HTMLButtonElement>("[data-task-pane-close]")!.click();
    expect(doc.querySelector("[data-task-pane-leave-dialog]")).not.toBeNull();
    doc.querySelector<HTMLButtonElement>("[data-task-pane-leave-discard]")!.click();
    await waitForCondition(() => !doc.querySelector("[data-task-pane]"), "pane closed after discarding");
  });

  it("preserves dirty drafts on pointer task switch and limits Board j/k selection to visible cards (4747455907 / 4747455915)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusTodo = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const statusDoing = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const projectA: ProjectDto = {
      ...makeProject(wksA, projA, statusTodo, "Project Alpha"),
      statuses: [
        { id: statusTodo, projectId: projA, name: "To Do", category: "todo", position: 0 },
        { id: statusDoing, projectId: projA, name: "Doing", category: "in_progress", position: 1 },
      ],
    };
    const parentTask = {
      ...makeTask(wksA, projA, statusTodo, 51, "Parent Card"),
      sortOrder: "a",
    };
    const subtask = {
      ...makeTask(wksA, projA, statusTodo, 52, "Hidden Board Subtask"),
      projectId: null,
      parentTaskId: parentTask.id,
      sortOrder: "b",
    };
    const secondCard = {
      ...makeTask(wksA, projA, statusDoing, 53, "Second Card"),
      sortOrder: "c",
    };
    const tasksById = new Map([
      [parentTask.id, parentTask],
      [subtask.id, subtask],
      [secondCard.id, secondCard],
    ]);

    const { win, doc } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(146),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          tasks: [parentTask, subtask, secondCard],
        });
      }
      if (path.startsWith("/api/v1/tasks/")) {
        const id = path.slice("/api/v1/tasks/".length);
        const found = tasksById.get(id as typeof parentTask.id);
        if (found) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, task: found });
        }
      }
      if (path.endsWith("/members")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, members: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector(`[data-task-row="${parentTask.id}"]`) !== null,
      "list rows rendered",
    );

    // 1. Open parentTask, edit draft, then click secondCard row — dirty draft must be preserved
    doc.querySelector<HTMLElement>(`[data-task-row="${parentTask.id}"]`)!.click();
    await waitForCondition(
      () => doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value === "Parent Card",
      "parent pane opened",
    );
    const titleInput = doc.querySelector<HTMLInputElement>("[data-task-pane-title]")!;
    // Invalid completion keeps this draft local even with automatic saving.
    doc.querySelector<HTMLInputElement>("[data-task-pane-completed-at]")!.value = "invalid";
    titleInput.value = "Unsaved Parent Draft";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    doc.querySelector<HTMLElement>(`[data-task-row="${secondCard.id}"]`)!.click();
    await flushUiTicks(4);
    expect(doc.querySelector("[data-task-pane-public-id]")?.textContent).toBe(parentTask.id);
    expect(doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value).toBe(
      "Unsaved Parent Draft",
    );

    // Close dirty pane explicitly, switch to Board view, and test j/k/Enter skipping hidden subtask
    doc.querySelector<HTMLButtonElement>("[data-task-pane-leave-continue]")?.click();
    await flushUiTicks(4);
    doc.querySelector<HTMLButtonElement>("[data-task-pane-close]")!.click();
    doc.querySelector<HTMLButtonElement>("[data-task-pane-leave-discard]")!.click();
    await waitForCondition(() => !doc.querySelector("[data-task-pane]"), "pane closed after discarding");

    doc.querySelector<HTMLButtonElement>('[data-nav-view="board"]')!.click();
    await waitForCondition(
      () => doc.querySelector(`[data-board-card="${secondCard.id}"]`) !== null,
      "board cards rendered",
    );
    expect(doc.querySelector(`[data-board-card="${subtask.id}"]`)).toBeNull();

    // First j selects parentTask, second j skips subtask and selects secondCard
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
    expect(new URLSearchParams(win.location.search).get("task")).toBe(parentTask.id);
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
    expect(new URLSearchParams(win.location.search).get("task")).toBe(secondCard.id);

    // Enter opens secondCard (not subtask)
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitForCondition(
      () => doc.querySelector("[data-task-pane-public-id]")?.textContent === secondCard.id,
      "second card pane opened via Enter",
    );
  });

  it("defers URL TaskPane and task requests on Settings until returning to List (4747595354)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusTodo = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projectA = makeProject(wksA, projA, statusTodo, "Project Alpha");
    const taskA = makeTask(wksA, projA, statusTodo, 61, "Restored Pane Task");

    const taskRequests: string[] = [];
    const { doc } = await mountMockedShell(
      async (path) => {
        if (path.includes("/tasks")) taskRequests.push(path);
        if (path === "/api/v1/me") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: { id: userId, email: "alice@example.com", displayName: "Alice" },
            memberships: [
              {
                membershipId: makeMembershipId(147),
                workspaceId: wksA,
                workspaceSlug: "ws-a",
                workspaceName: "WS A",
                role: "admin",
              },
            ],
          } satisfies MeResponse);
        }
        if (path === `/api/v1/workspaces/${wksA}/projects`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
        }
        if (path === `/api/v1/workspaces/${wksA}/settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            settings: {
              workspaceId: wksA,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: "2026-11-28T12:00:00.000Z",
            } satisfies WorkspaceSettingsDto,
          });
        }
        if (path === `/api/v1/projects/${projA}/tasks`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
        }
        if (path === `/api/v1/tasks/${taskA.id}`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, task: taskA });
        }
        if (path.endsWith("/members") || path.endsWith("/tokens") || path.endsWith("/invitations")) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, members: [], tokens: [], invitations: [] });
        }
        if (path.endsWith("/signup-policy")) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, mode: "invite_only" });
        }
        if (path.endsWith("/dev-settings")) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            allowed: false,
            canManage: true,
            dev: null,
            statuses: projectA.statuses,
          } satisfies ProjectDevSettingsResponse);
        }
        throw new Error(`Unexpected request: GET ${path}`);
      },
      `http://localhost:3000/app?workspace=${wksA}&project=${projA}&view=settings&task=${taskA.id}`,
    );

    await waitForCondition(
      () => doc.querySelector("[data-workspace-settings-form]") !== null,
      "settings rendered",
    );
    await flushUiTicks(4);
    expect(doc.querySelector("aside[data-task-pane]")).toBeNull();
    expect(taskRequests).toEqual([]);

    doc.querySelector<HTMLButtonElement>('[data-nav-view="list"]')!.click();
    await waitForCondition(
      () => doc.querySelector("[data-task-pane-public-id]")?.textContent === taskA.id,
      "the task selected in the URL opens on List",
    );
    expect(doc.querySelector<HTMLElement>("aside[data-task-pane]")!.hidden).toBe(false);
    expect(taskRequests).toContain(`/api/v1/projects/${projA}/tasks`);
  });

  it("preserves dirty TaskPane drafts when switching projects or workspaces (4747667248)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const wksB = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(7));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const projectB = makeProject(wksA, projB, statusB, "Project Beta");
    const taskA = makeTask(wksA, projA, statusA, 71, "Dirty Alpha Task");

    const { win, doc, shell } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(148),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
            {
              membershipId: makeMembershipId(149),
              workspaceId: wksB,
              workspaceSlug: "ws-b",
              workspaceName: "WS B",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA, projectB] });
      }
      if (path === `/api/v1/workspaces/${wksB}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [] });
      }
      if (path.endsWith("/settings")) {
        const wsId = path.includes(wksA) ? wksA : wksB;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wsId,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
      }
      if (path === `/api/v1/projects/${projB}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path === `/api/v1/tasks/${taskA.id}`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, task: taskA });
      }
      if (path.endsWith("/members")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, members: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: path.includes(projA) ? projectA.statuses : projectB.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () =>
        doc.querySelector(`[data-task-row="${taskA.id}"]`) !== null &&
        doc.querySelector(`[data-project-id="${projB}"]`) !== null,
      "projects and task rendered",
    );

    doc.querySelector<HTMLElement>(`[data-task-row="${taskA.id}"]`)!.click();
    await waitForCondition(
      () => doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value === "Dirty Alpha Task",
      "task pane opened",
    );
    const titleInput = doc.querySelector<HTMLInputElement>("[data-task-pane-title]")!;
    // Invalid completion keeps this draft local even with automatic saving.
    doc.querySelector<HTMLInputElement>("[data-task-pane-completed-at]")!.value = "invalid";
    titleInput.value = "Unsaved Cross-Project Draft";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    // Clicking Project Beta in the sidebar must keep Project Alpha and the dirty pane intact
    doc.querySelector<HTMLButtonElement>(`[data-project-id="${projB}"]`)!.click();
    await flushUiTicks(4);
    expect(shell.getActiveProjectId()).toBe(projA);
    expect(doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value).toBe(
      "Unsaved Cross-Project Draft",
    );

    // Switching workspace must also preserve Workspace A and the dirty pane
    const wsSelect = doc.querySelector<HTMLSelectElement>("[data-workspace-select]")!;
    wsSelect.value = wksB;
    wsSelect.dispatchEvent(new win.Event("change") as unknown as Event);
    await flushUiTicks(4);
    expect(shell.getActiveWorkspaceId()).toBe(wksA);
    expect(doc.querySelector<HTMLSelectElement>("[data-workspace-select]")?.value).toBe(wksA);
    expect(doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value).toBe(
      "Unsaved Cross-Project Draft",
    );

    await waitForCondition(() => !doc.querySelector<HTMLElement>("[data-task-pane-dirty-bar]")?.hidden, "autosave rejected");
    // Once closed explicitly, switching to Project Beta succeeds
    doc.querySelector<HTMLButtonElement>("[data-task-pane-leave-continue]")?.click();
    await flushUiTicks(4);
    doc.querySelector<HTMLButtonElement>("[data-task-pane-close]")!.click();
    doc.querySelector<HTMLButtonElement>("[data-task-pane-leave-discard]")!.click();
    await waitForCondition(() => !doc.querySelector("[data-task-pane]"), "pane closed after discarding");
    doc.querySelector<HTMLButtonElement>(`[data-project-id="${projB}"]`)!.click();
    await waitForCondition(
      () => shell.getActiveProjectId() === projB,
      "switched to project B after closing pane",
    );
  });

  it("disposes a clean TaskPane when creating a new project and keeps a dirty TaskPane intact (4748590994)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projC = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(7));
    const statusC = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(8));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const projectB = makeProject(wksA, projB, statusB, "Created Clean Beta");
    const projectC = makeProject(wksA, projC, statusC, "Created While Dirty Gamma");
    const taskA = makeTask(wksA, projA, statusA, 81, "Alpha Task");
    const projectsList = [projectA];

    const { win, doc, shell } = await mountMockedShell(async (path, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(150),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects` && method === "GET") {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [...projectsList] });
      }
      if (path === `/api/v1/workspaces/${wksA}/projects` && method === "POST") {
        const nextProject = projectsList.length === 1 ? projectB : projectC;
        projectsList.push(nextProject);
        return jsonResponse({ contractVersion: CONTRACT_VERSION, project: nextProject }, 201);
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path === `/api/v1/tasks/${taskA.id}`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, task: taskA });
      }
      if (path.endsWith("/members")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, members: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector(`[data-task-row="${taskA.id}"]`) !== null,
      "alpha task rendered",
    );

    // 1. Open clean pane on Project A, create Project B -> pane must be disposed & URL task cleared
    doc.querySelector<HTMLElement>(`[data-task-row="${taskA.id}"]`)!.click();
    await waitForCondition(
      () => doc.querySelector("[data-task-pane-public-id]")?.textContent === taskA.id,
      "clean pane opened",
    );

    doc.querySelector<HTMLButtonElement>("[data-toggle-new-project]")!.click();
    const nameInput1 = doc.querySelector<HTMLInputElement>("[data-new-project-name]")!;
    nameInput1.value = "Created Clean Beta";
    nameInput1.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-new-project-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () => shell.getActiveProjectId() === projB,
      "switched to newly created project B",
    );
    expect(doc.querySelector("[data-task-pane]")).toBeNull();
    expect(new URLSearchParams(win.location.search).get("task")).toBeNull();

    // 2. Switch back to Project A, open dirty pane, create Project C -> stays on Project A with dirty draft intact
    doc.querySelector<HTMLButtonElement>(`[data-project-id="${projA}"]`)!.click();
    await waitForCondition(
      () => doc.querySelector(`[data-task-row="${taskA.id}"]`) !== null,
      "back on project A",
    );
    doc.querySelector<HTMLElement>(`[data-task-row="${taskA.id}"]`)!.click();
    await waitForCondition(
      () => doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value === "Alpha Task",
      "alpha pane reopened",
    );
    const titleInput = doc.querySelector<HTMLInputElement>("[data-task-pane-title]")!;
    // Invalid completion keeps this draft local even with automatic saving.
    doc.querySelector<HTMLInputElement>("[data-task-pane-completed-at]")!.value = "invalid";
    titleInput.value = "Unsaved During Project Create";
    titleInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    doc.querySelector<HTMLButtonElement>("[data-toggle-new-project]")!.click();
    const nameInput2 = doc.querySelector<HTMLInputElement>("[data-new-project-name]")!;
    nameInput2.value = "Created While Dirty Gamma";
    nameInput2.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-new-project-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () => doc.querySelector(`[data-project-id="${projC}"]`) !== null,
      "project C listed in sidebar",
    );
    expect(shell.getActiveProjectId()).toBe(projA);
    expect(doc.querySelector<HTMLInputElement>("[data-task-pane-title]")?.value).toBe(
      "Unsaved During Project Create",
    );
  });

  it("disables workspace settings edits and surfaces an error when loading workspace settings fails (4725545625)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    let patchCalls = 0;

    const { win, doc } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(150),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings` && (init?.method ?? "GET") === "GET") {
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            error: {
              code: "INTERNAL_ERROR",
              messageKey: "error.generic",
              message: "Failed to load settings",
            },
          },
          500,
        );
      }
      if (path === `/api/v1/workspaces/${wksA}/settings` && init?.method === "PATCH") {
        patchCalls += 1;
        return jsonResponse({ contractVersion: CONTRACT_VERSION }, 200);
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "settings nav ready",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () =>
        doc.querySelector("[data-ws-dev-toggle]") !== null &&
        doc.querySelector('[role="alert"]') !== null,
      "workspace settings error alert rendered",
    );

    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.disabled).toBe(true);
    expect(doc.querySelector<HTMLButtonElement>("[data-ws-dev-save]")!.disabled).toBe(true);
    expect(doc.querySelector('[role="alert"]')!.textContent).toContain("Something went wrong");

    doc
      .querySelector<HTMLFormElement>("[data-workspace-settings-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await flushUiTicks(4);

    expect(patchCalls).toBe(0);
  });

  it("preserves a newer task draft edited while task creation is pending (4725624219)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const firstTask = makeTask(wksA, projA, statusA, 40, "First task");

    let created = false;
    let resolveCreate!: (res: Response) => void;
    const createDeferred = new Promise<Response>((resolve) => {
      resolveCreate = resolve;
    });

    const { win, doc } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(160),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks` && (init?.method ?? "GET") === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          tasks: created ? [firstTask] : [],
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks` && init?.method === "POST") {
        created = true;
        return createDeferred;
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-list-add]") !== null,
      "task creation form rendered",
    );

    doc.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    const input1 = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    input1.value = "First task";
    input1.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-create-task-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    // Edit draft for a second task before the first POST settles
    const inputPending = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    inputPending.value = "Second task draft";
    inputPending.dispatchEvent(new win.Event("input") as unknown as Event);

    resolveCreate(jsonResponse({ contractVersion: CONTRACT_VERSION, task: firstTask }, 201));
    await waitForCondition(
      () => doc.body.textContent?.includes("First task") ?? false,
      "first task rendered after reload",
    );

    expect(doc.querySelector<HTMLInputElement>("[data-task-title-input]")!.value).toBe(
      "Second task draft",
    );
  });

  it("clears selectable search results immediately when changing the search query (4725652794)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const projCurrent = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(7));
    const statusCur = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(8));
    const projectCur = makeProject(wksA, projCurrent, statusCur, "Current Project");
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const projectB = makeProject(wksA, projB, statusB, "Project Beta");
    const task1 = {
      ...makeTask(wksA, projA, statusA, 50, "Task One"),
      issueKey: "PRD-1",
    };
    const task2 = {
      ...makeTask(wksA, projB, statusB, 51, "Task Two"),
      issueKey: "PRD-2",
    };

    let resolveSecondSearch!: (res: Response) => void;
    const secondSearchDeferred = new Promise<Response>((resolve) => {
      resolveSecondSearch = resolve;
    });
    const searchQueries: string[] = [];

    const { win, doc, shell } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(170),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          projects: [projectCur, projectA, projectB],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectCur.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      if (path.startsWith(`/api/v1/workspaces/${wksA}/tasks/search`)) {
        const q = new URL(path, "http://127.0.0.1:3000").searchParams.get("q") ?? "";
        searchQueries.push(q);
        if (q === "PRD-1") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            items: [{ matchKind: "exact_key", task: task1 }],
            nextCursor: null,
          });
        }
        if (q === "PRD-2") {
          return secondSearchDeferred;
        }
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => shell.getActiveProjectId() === projCurrent,
      "initial project loaded",
    );

    await shell.openSearch();
    const searchInput = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    const dialog = doc.querySelector<HTMLDialogElement>("[data-search-dialog]")!;
    const searchForm = dialog.querySelector("form")!;

    searchInput.value = "PRD-1";
    searchInput.dispatchEvent(new win.Event("input") as unknown as Event);
    await waitForCondition(
      () => doc.querySelector(`[data-search-result-id="${task1.id}"]`) !== null,
      "PRD-1 result rendered",
    );

    // Replace query with PRD-2 and immediately press Enter / submit before PRD-2 resolves
    searchInput.value = "PRD-2";
    searchInput.dispatchEvent(new win.Event("input") as unknown as Event);
    expect(doc.querySelectorAll("[data-search-result-id]").length).toBe(0);

    searchInput.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Enter", cancelable: true }) as unknown as Event,
    );
    searchForm.dispatchEvent(
      new win.Event("submit", { cancelable: true }) as unknown as Event,
    );
    await waitForCondition(
      () => searchQueries.includes("PRD-2"),
      "PRD-2 search dispatched on submit",
    );

    // Previous PRD-1 result must NOT have been selected
    expect(shell.getActiveProjectId()).toBe(projCurrent);
    expect(dialog.open || dialog.hasAttribute("open")).toBe(true);
    expect(doc.querySelectorAll("[data-search-result-id]").length).toBe(0);

    // Once PRD-2 finishes, selecting via Enter navigates to task2's project (projB)
    resolveSecondSearch(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        items: [{ matchKind: "exact_key", task: task2 }],
        nextCursor: null,
      }),
    );
    await waitForCondition(
      () => doc.querySelector(`[data-search-result-id="${task2.id}"]`) !== null,
      "PRD-2 result rendered",
    );

    searchInput.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Enter", cancelable: true }) as unknown as Event,
    );
    await waitForCondition(
      () => shell.getActiveProjectId() === projB,
      "PRD-2 selected on Enter",
    );
  });

  it("preserves project dev settings drafts edited during background reloads and workspace saves (4725756197)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const nspA = generateEntityId("ins", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const statusTodo = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusInProgress = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const now = "2026-11-28T12:00:00.000Z";

    const projectA: ProjectDto = {
      ...makeProject(wksA, projA, statusTodo, "Dev Project"),
      kind: "development",
      statuses: [
        {
          id: statusTodo,
          projectId: projA,
          name: "To Do",
          category: "todo",
          position: 0,
        },
        {
          id: statusInProgress,
          projectId: projA,
          name: "In Progress",
          category: "in_progress",
          position: 1,
        },
      ],
      devSettings: {
        namespaceId: nspA,
        projectId: projA,
        prefix: "PRD",
        branchPrefix: "prd",
        startStatusId: null,
        oldPrefixes: [],
        enabledAt: now,
        updatedAt: now,
      },
    };

    const devSettingsBody: ProjectDevSettingsResponse = {
      contractVersion: CONTRACT_VERSION,
      allowed: true,
      canManage: true,
      dev: projectA.devSettings,
      statuses: projectA.statuses,
    };

    let delayReload = false;
    let resolveDelayedDevGet: ((res: Response) => void) | null = null;
    let wsDevEnabled = true;

    const { win, doc } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(180),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings` && (init?.method ?? "GET") === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: wsDevEnabled,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings` && init?.method === "PATCH") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as {
          devProjectsEnabled?: boolean;
        };
        wsDevEnabled = parsed.devProjectsEnabled ?? wsDevEnabled;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: wsDevEnabled,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path === `/api/v1/projects/${projA}/dev-settings`) {
        if (delayReload) {
          return new Promise<Response>((resolve) => {
            resolveDelayedDevGet = resolve;
          });
        }
        return jsonResponse(devSettingsBody);
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "initial shell loaded",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () => doc.querySelector<HTMLInputElement>("[data-proj-prefix-input]")?.value === "PRD",
      "initial dev settings loaded",
    );

    // Return to List, then re-enter Settings with a deferred background reload
    doc.querySelector<HTMLButtonElement>('[data-nav-view="list"]')!.click();
    await waitForCondition(
      () => doc.querySelector("[data-list-add]") !== null,
      "returned to list",
    );

    delayReload = true;
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () =>
        doc.querySelector("[data-proj-prefix-input]") !== null &&
        resolveDelayedDevGet !== null,
      "settings rendered immediately while background reload is in flight",
    );

    const prefixInput = doc.querySelector<HTMLInputElement>("[data-proj-prefix-input]")!;
    prefixInput.value = "CUSTOM";
    prefixInput.dispatchEvent(new win.Event("input") as unknown as Event);

    const startSelect = doc.querySelector<HTMLSelectElement>(
      "[data-proj-start-status-select]",
    )!;
    startSelect.value = statusInProgress;
    startSelect.dispatchEvent(new win.Event("change") as unknown as Event);

    // Finish background reload -> unsaved edits must survive
    delayReload = false;
    resolveDelayedDevGet!(jsonResponse(devSettingsBody));
    await flushUiTicks(6);

    expect(doc.querySelector<HTMLInputElement>("[data-proj-prefix-input]")!.value).toBe(
      "CUSTOM",
    );
    expect(
      doc.querySelector<HTMLSelectElement>("[data-proj-start-status-select]")!.value,
    ).toBe(statusInProgress);

    // Saving workspace settings triggers loadProjectData(), which must also keep those drafts
    doc
      .querySelector<HTMLFormElement>("[data-workspace-settings-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(
      () =>
        doc
          .querySelector(".prood-status-banner")
          ?.textContent?.includes("Settings saved") ?? false,
      "workspace settings saved",
    );

    expect(doc.querySelector<HTMLInputElement>("[data-proj-prefix-input]")!.value).toBe(
      "CUSTOM",
    );
    expect(
      doc.querySelector<HTMLSelectElement>("[data-proj-start-status-select]")!.value,
    ).toBe(statusInProgress);
  });

  it("preserves unsaved workspace dev-toggle changes across background reloads and project switches (4725883525)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const projectB = makeProject(wksA, projB, statusB, "Project Beta");
    const now = "2026-11-28T12:00:00.000Z";

    let delayWsSettings = false;
    let resolveDelayedWsSettings: ((res: Response) => void) | null = null;

    const wsSettingsBody: WorkspaceSettingsDto = {
      workspaceId: wksA,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "UTC",
      updatedAt: now,
    };

    const { win, doc, shell } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(190),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA, projectB] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        if (delayWsSettings) {
          return new Promise<Response>((resolve) => {
            resolveDelayedWsSettings = resolve;
          });
        }
        return jsonResponse({ contractVersion: CONTRACT_VERSION, settings: wsSettingsBody });
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: path.includes(projA) ? projectA.statuses : projectB.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "initial shell loaded",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () => doc.querySelector("[data-ws-dev-toggle]") !== null,
      "initial settings loaded",
    );
    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.checked).toBe(false);

    // Return to List, then re-open Settings with a delayed background settings reload
    doc.querySelector<HTMLButtonElement>('[data-nav-view="list"]')!.click();
    await waitForCondition(
      () => doc.querySelector("[data-list-add]") !== null,
      "returned to list",
    );

    delayWsSettings = true;
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () =>
        doc.querySelector("[data-ws-dev-toggle]") !== null &&
        resolveDelayedWsSettings !== null,
      "settings rendered while background settings GET is pending",
    );

    const toggle = doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!;
    toggle.checked = true;
    toggle.dispatchEvent(new win.Event("change") as unknown as Event);

    // Resolve delayed background reload returning false -> unsaved true must survive
    delayWsSettings = false;
    resolveDelayedWsSettings!(
      jsonResponse({ contractVersion: CONTRACT_VERSION, settings: wsSettingsBody }),
    );
    await flushUiTicks(6);
    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.checked).toBe(true);

    // Selecting another project re-renders Settings and loads projB -> unsaved true must survive
    doc.querySelector<HTMLButtonElement>(`[data-project-id="${projB}"]`)!.click();
    await waitForCondition(
      () => shell.getActiveProjectId() === projB,
      "switched to project B",
    );
    await flushUiTicks(4);
    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.checked).toBe(true);
  });

  it("rejects workspace-settings reads that predate a successful save (4725907331)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const now = "2026-11-28T12:00:00.000Z";

    let delayWsSettings = false;
    let resolveDelayedWsSettings: ((res: Response) => void) | null = null;
    let currentEnabled = false;

    const { win, doc } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(200),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS Alpha",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings` && (init?.method ?? "GET") === "GET") {
        if (delayWsSettings) {
          return new Promise<Response>((resolve) => {
            resolveDelayedWsSettings = resolve;
          });
        }
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: currentEnabled,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings` && init?.method === "PATCH") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as {
          devProjectsEnabled?: boolean;
        };
        currentEnabled = parsed.devProjectsEnabled ?? currentEnabled;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: currentEnabled,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: currentEnabled,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "initial shell loaded",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () => doc.querySelector("[data-ws-dev-toggle]") !== null,
      "initial settings loaded",
    );

    doc.querySelector<HTMLButtonElement>('[data-nav-view="list"]')!.click();
    await waitForCondition(
      () => doc.querySelector("[data-list-add]") !== null,
      "returned to list",
    );

    delayWsSettings = true;
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () =>
        doc.querySelector("[data-ws-dev-toggle]") !== null &&
        resolveDelayedWsSettings !== null,
      "settings rendered while pre-save GET is pending",
    );

    // Toggle to true and save immediately BEFORE the older background GET finishes
    const toggle = doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!;
    toggle.checked = true;
    toggle.dispatchEvent(new win.Event("change") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-workspace-settings-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () =>
        doc
          .querySelector(".prood-status-banner")
          ?.textContent?.includes("Settings saved") ?? false,
      "workspace settings saved",
    );
    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.checked).toBe(true);

    // Older background GET finally arrives with pre-save false -> must be rejected
    delayWsSettings = false;
    resolveDelayedWsSettings!(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        settings: {
          workspaceId: wksA,
          defaultLocale: "en",
          devProjectsEnabled: false,
          timezone: "UTC",
          updatedAt: now,
        } satisfies WorkspaceSettingsDto,
      }),
    );
    await flushUiTicks(6);

    expect(doc.querySelector<HTMLInputElement>("[data-ws-dev-toggle]")!.checked).toBe(true);
  });

  it("preserves SSE task.started updates that arrive while listProjectTasks is in flight", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(11));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(12));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(13));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(14));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(15));
    const statusTodoB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(16));
    const statusProgB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(17));
    const evtId = generateEntityId("evt", 1_795_000_000_000, new Uint8Array(10).fill(18));

    const projectA = makeProject(wksA, projA, statusA, "Alpha");
    const projectB: ProjectDto = {
      ...makeProject(wksA, projB, statusTodoB, "Beta"),
      statuses: [
        { id: statusTodoB, projectId: projB, name: "To Do", category: "todo", position: 0 },
        {
          id: statusProgB,
          projectId: projB,
          name: "In Progress",
          category: "in_progress",
          position: 1,
        },
      ],
    };
    const taskA = makeTask(wksA, projA, statusA, 20, "Task A");
    const staleTaskB = makeTask(wksA, projB, statusTodoB, 21, "Race Target");

    const NativeEventTarget = globalThis.EventTarget;
    const NativeMessageEvent = globalThis.MessageEvent;
    const esInstances: Array<{
      emit(eventName: string, payload: unknown): void;
      close(): void;
    }> = [];
    class MockEventSource extends NativeEventTarget {
      readyState = 1;
      constructor(public url: string) {
        super();
        esInstances.push(this);
      }
      emit(eventName: string, payload: unknown) {
        this.dispatchEvent(
          new NativeMessageEvent(eventName, { data: JSON.stringify(payload) }),
        );
      }
      close() {
        this.readyState = 2;
      }
    }

    let resolveBetaTasks: ((res: Response) => void) | null = null;

    vi.resetModules();
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
    vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
    vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("CustomEvent", win.CustomEvent);
    vi.stubGlobal("customElements", win.customElements);
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input.toString();
      const path =
        new URL(raw, "http://127.0.0.1:3000").pathname +
        new URL(raw, "http://127.0.0.1:3000").search;
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(101),
              workspaceId: wksA,
              workspaceSlug: "alpha",
              workspaceName: "Alpha",
              role: "admin",
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA, projectB] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          },
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
      }
      if (path === `/api/v1/projects/${projB}/tasks`) {
        return new Promise<Response>((resolve) => {
          resolveBetaTasks = resolve;
        });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const web = await import("@prood/web");
    const shell = doc.createElement("prood-shell") as unknown as InstanceType<
      typeof web.ProodShellElement
    >;
    doc.body.appendChild(shell as unknown as Node);

    await waitForCondition(
      () =>
        doc.querySelector(`[data-task-row="${taskA.id}"]`) !== null &&
        esInstances.length === 1,
      "initial shell and SSE controller ready",
    );

    esInstances[0]!.emit("ready", {
      contractVersion: CONTRACT_VERSION,
      type: "ready",
      workspaceId: wksA,
      projectId: null,
      cursor: `v2:sq:epc_test:${wksA}:1`,
    });

    // Switch to Project Beta while its REST /tasks call remains pending
    doc.querySelector<HTMLButtonElement>(`[data-project-id="${projB}"]`)!.click();
    await waitForCondition(
      () => resolveBetaTasks !== null,
      "Project Beta task load in flight",
    );

    // Emit SSE task.started for staleTaskB BEFORE the stale REST response resolves
    esInstances[0]!.emit("change", {
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: evtId,
      eventType: "task.started",
      workspaceId: wksA,
      projectId: projB,
      taskId: staleTaskB.id,
      task: {
        ...staleTaskB,
        statusId: statusProgB,
        assigneeId: userId,
        assigneeDisplayName: "Alice",
        updatedAt: "2026-11-28T12:05:00.000Z",
      },
      occurredAt: "2026-11-28T12:05:00.000Z",
      cursor: `v2:sq:epc_test:${wksA}:2`,
    });

    // Delayed stale REST response resolves with old unstarted state -> SSE change must win!
    resolveBetaTasks!(
      jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [staleTaskB] }),
    );
    await waitForCondition(
      () => doc.querySelector(`[data-task-row="${staleTaskB.id}"]`) !== null,
      "Project Beta task rendered",
    );

    const row = doc.querySelector(`[data-task-row="${staleTaskB.id}"]`)!;
    expect(
      row.querySelector("[data-task-status]")?.getAttribute("data-task-status"),
    ).toBe(statusProgB);
    expect(
      row.querySelector("[data-task-assignee]")?.getAttribute("data-task-assignee"),
    ).toBe(userId);
    expect(row.querySelector("[data-task-assignee]")?.textContent?.trim()).toBe("Alice");
    shell.remove();
  });

  it.each(["prompt", "late"])("reconciles a %s initial SSE ready without redundant snapshots", async timing => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(21));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(22));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(23));
    const statusTodo = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(24));
    const statusProg = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(25));

    const projectA: ProjectDto = {
      ...makeProject(wksA, projA, statusTodo, "Alpha"),
      statuses: [
        { id: statusTodo, projectId: projA, name: "To Do", category: "todo", position: 0 },
        {
          id: statusProg,
          projectId: projA,
          name: "In Progress",
          category: "in_progress",
          position: 1,
        },
      ],
    };
    const beforeTask = makeTask(wksA, projA, statusTodo, 30, "Gap Target");
    const afterTask: TaskDto = {
      ...beforeTask,
      statusId: statusProg,
      assigneeId: userId,
      assigneeDisplayName: "Alice",
      updatedAt: "2026-11-28T12:02:00.000Z",
    };

    let cursorReady = false;
    const initialReady = {
      contractVersion: CONTRACT_VERSION,
      type: "ready",
      workspaceId: wksA,
      projectId: null,
      cursor: `v2:sq:epc_test:${wksA}:1`,
    };
    const NativeEventTarget = globalThis.EventTarget;
    const NativeMessageEvent = globalThis.MessageEvent;
    const esInstances: Array<{
      emit(eventName: string, payload: unknown): void;
      close(): void;
    }> = [];
    class MockEventSource extends NativeEventTarget {
      readyState = 1;
      constructor(public url: string) {
        super();
        esInstances.push(this);
        if (timing === "prompt") queueMicrotask(() => this.emit("ready", initialReady));
      }
      emit(eventName: string, payload: unknown) {
        if (eventName === "ready") cursorReady = true;
        this.dispatchEvent(
          new NativeMessageEvent(eventName, { data: JSON.stringify(payload) }),
        );
      }
      close() {
        this.readyState = 2;
      }
    }

    let taskFetchCount = 0;

    vi.resetModules();
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
    vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
    vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("CustomEvent", win.CustomEvent);
    vi.stubGlobal("customElements", win.customElements);
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    let taskTemplates = 0;
    let projectTemplates = 0;
    let deliverTemplates!: () => void;
    const pendingTemplates = new Promise<void>(resolve => { deliverTemplates = resolve; });
    const snapshotStarts: boolean[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input.toString();
      const parsed = new URL(raw, "http://127.0.0.1:3000");
      const path = parsed.pathname + parsed.search;
      if (parsed.pathname.endsWith("/task-templates")) {
        taskTemplates++;
        await pendingTemplates;
        return jsonResponse({ contractVersion: CONTRACT_VERSION, templates: [{ id: "template", name: "Daily" }] });
      }
      if (parsed.pathname.endsWith("/project-templates")) {
        projectTemplates++;
        return jsonResponse({ contractVersion: CONTRACT_VERSION, templates: [] });
      }
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(102),
              workspaceId: wksA,
              workspaceSlug: "alpha",
              workspaceName: "Alpha",
              role: "admin",
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        snapshotStarts.push(cursorReady);
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          },
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        taskFetchCount += 1;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          tasks: [cursorReady ? afterTask : beforeTask],
        });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const web = await import("@prood/web");
    const shell = doc.createElement("prood-shell") as unknown as InstanceType<
      typeof web.ProodShellElement
    >;
    doc.body.appendChild(shell as unknown as Node);

    await waitForCondition(
      () =>
        doc.querySelector(`[data-task-row="${beforeTask.id}"]`) !== null &&
        esInstances.length === 1,
      "initial snapshot rendered",
    );
    expect(taskFetchCount).toBe(1);
    expect(taskTemplates).toBe(1);
    expect(projectTemplates).toBe(1);
    const firstRow = doc.querySelector("[data-task-row]");
    deliverTemplates();
    await flushUiTicks(4);
    expect(doc.querySelector("[data-task-row]")).toBe(firstRow);
    if (timing === "late") {
      expect(doc.querySelector(`[data-task-row="${beforeTask.id}"] [data-task-status]`)
        ?.getAttribute("data-task-status")).toBe(statusTodo);
      esInstances[0]!.emit("ready", initialReady);
    }

    const expectedFetches = timing === "late" ? 2 : 1;
    await waitForCondition(
      () =>
        taskFetchCount === expectedFetches &&
        doc
          .querySelector(`[data-task-row="${beforeTask.id}"] [data-task-status]`)
          ?.getAttribute("data-task-status") === statusProg,
      "initial ready reconciles missed mutation",
    );

    // Subsequent non-initial ready frame must not trigger redundant full reloads
    esInstances[0]!.emit("ready", {
      contractVersion: CONTRACT_VERSION,
      type: "ready",
      workspaceId: wksA,
      projectId: null,
      cursor: `v2:sq:epc_test:${wksA}:2`,
    });
    await flushUiTicks(4);
    expect(taskFetchCount).toBe(expectedFetches);
    expect(taskTemplates).toBe(expectedFetches);
    expect(projectTemplates).toBe(expectedFetches);
    expect(snapshotStarts).toEqual(timing === "late" ? [false, true] : [true]);
    shell.remove();
  });

  it("preserves input focus and caret selection across SSE-triggered renders", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(31));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(32));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(33));
    const statusTodo = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(34));
    const statusProg = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(35));
    const evtId = generateEntityId("evt", 1_795_000_000_000, new Uint8Array(10).fill(36));

    const projectA: ProjectDto = {
      ...makeProject(wksA, projA, statusTodo, "Alpha"),
      statuses: [
        { id: statusTodo, projectId: projA, name: "To Do", category: "todo", position: 0 },
        {
          id: statusProg,
          projectId: projA,
          name: "In Progress",
          category: "in_progress",
          position: 1,
        },
      ],
    };
    const existingTask = makeTask(wksA, projA, statusTodo, 40, "Existing Task");

    const NativeEventTarget = globalThis.EventTarget;
    const NativeMessageEvent = globalThis.MessageEvent;
    const esInstances: Array<{
      emit(eventName: string, payload: unknown): void;
      close(): void;
    }> = [];
    class MockEventSource extends NativeEventTarget {
      readyState = 1;
      constructor(public url: string) {
        super();
        esInstances.push(this);
      }
      emit(eventName: string, payload: unknown) {
        this.dispatchEvent(
          new NativeMessageEvent(eventName, { data: JSON.stringify(payload) }),
        );
      }
      close() {
        this.readyState = 2;
      }
    }

    vi.resetModules();
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
    vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
    vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("CustomEvent", win.CustomEvent);
    vi.stubGlobal("customElements", win.customElements);
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input.toString();
      const parsed = new URL(raw, "http://127.0.0.1:3000");
      const path = parsed.pathname + parsed.search;
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: [
            {
              membershipId: makeMembershipId(103),
              workspaceId: wksA,
              workspaceSlug: "alpha",
              workspaceName: "Alpha",
              role: "admin",
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          },
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [existingTask] });
      }
      if (path.endsWith("/dev-settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const web = await import("@prood/web");
    const shell = doc.createElement("prood-shell") as unknown as InstanceType<
      typeof web.ProodShellElement
    >;
    doc.body.appendChild(shell as unknown as Node);

    await waitForCondition(
      () =>
        doc.querySelector("[data-list-add]") !== null &&
        esInstances.length === 1,
      "create-task input and SSE controller ready",
    );

    doc.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    const originalInput = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    originalInput.focus();
    originalInput.value = "Draft typing title";
    originalInput.dispatchEvent(new win.Event("input") as unknown as Event);
    originalInput.setSelectionRange(5, 11);
    expect(doc.activeElement).toBe(originalInput);

    esInstances[0]!.emit("change", {
      contractVersion: CONTRACT_VERSION,
      type: "change",
      eventId: evtId,
      eventType: "task.started",
      workspaceId: wksA,
      projectId: projA,
      taskId: existingTask.id,
      task: {
        ...existingTask,
        statusId: statusProg,
        assigneeId: userId,
        assigneeDisplayName: "Alice",
        updatedAt: "2026-11-28T12:05:00.000Z",
      },
      occurredAt: "2026-11-28T12:05:00.000Z",
      cursor: `v2:sq:epc_test:${wksA}:2`,
    });

    await waitForCondition(
      () =>
        doc
          .querySelector(`[data-task-row="${existingTask.id}"] [data-task-status]`)
          ?.getAttribute("data-task-status") === statusProg,
      "SSE task.started reflected in list",
    );

    const recreatedInput = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    expect(recreatedInput).not.toBe(originalInput);
    expect(doc.activeElement).toBe(recreatedInput);
    expect(recreatedInput.value).toBe("Draft typing title");
    expect(recreatedInput.selectionStart).toBe(5);
    expect(recreatedInput.selectionEnd).toBe(11);
    shell.remove();
  });

  it("reconciles auth and clears view on terminal SSE error when session expires (401) or access is revoked", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(41));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(42));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(43));
    const statusTodo = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(44));
    const projectA = makeProject(wksA, projA, statusTodo, "Alpha");
    const taskA = makeTask(wksA, projA, statusTodo, 50, "Sensitive Task");

    const NativeEventTarget = globalThis.EventTarget;
    const NativeEvent = globalThis.Event;

    async function setupWithMeMode(revokedMode: "expired" | "removedMembership") {
      const esInstances: Array<{
        readyState: number;
        fail(): void;
        close(): void;
      }> = [];
      class MockEventSource extends NativeEventTarget {
        readyState = 1;
        constructor(public url: string) {
          super();
          esInstances.push(this);
        }
        fail() {
          this.readyState = 2;
          this.dispatchEvent(new NativeEvent("error"));
        }
        close() {
          this.readyState = 2;
        }
      }

      let revoked = false;
      vi.resetModules();
      const win = new Window({ url: "http://127.0.0.1:3000/" });
      const doc = win.document as unknown as Document;
      vi.stubGlobal("window", win);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("HTMLElement", win.HTMLElement);
      vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
      vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
      vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
      vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
      vi.stubGlobal("Element", win.Element);
      vi.stubGlobal("Node", win.Node);
      vi.stubGlobal("Event", win.Event);
      vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
      vi.stubGlobal("CustomEvent", win.CustomEvent);
      vi.stubGlobal("customElements", win.customElements);
      vi.stubGlobal("EventSource", MockEventSource);
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
      vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        const raw = typeof input === "string" ? input : input.toString();
        const parsed = new URL(raw, "http://127.0.0.1:3000");
        const path = parsed.pathname + parsed.search;
        if (path === "/api/v1/me") {
          if (revoked) {
            if (revokedMode === "expired") {
              return jsonResponse({ error: "unauthorized" }, 401);
            }
            return jsonResponse({
              contractVersion: CONTRACT_VERSION,
              user: { id: userId, email: "alice@example.com", displayName: "Alice" },
              memberships: [],
            });
          }
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: { id: userId, email: "alice@example.com", displayName: "Alice" },
            memberships: [
              {
                membershipId: makeMembershipId(104),
                workspaceId: wksA,
                workspaceSlug: "alpha",
                workspaceName: "Alpha",
                role: "admin",
              },
            ],
          });
        }
        if (path === `/api/v1/workspaces/${wksA}/projects`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
        }
        if (path === `/api/v1/workspaces/${wksA}/settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            settings: {
              workspaceId: wksA,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: "2026-11-28T12:00:00.000Z",
            },
          });
        }
        if (path === `/api/v1/projects/${projA}/tasks`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
        }
        if (path.endsWith("/dev-settings")) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            allowed: false,
            canManage: true,
            dev: null,
            statuses: projectA.statuses,
          } satisfies ProjectDevSettingsResponse);
        }
        throw new Error(`Unexpected request: ${path}`);
      });

      const web = await import("@prood/web");
      web.registerProodLoginForm();
      const shell = doc.createElement("prood-shell") as unknown as InstanceType<
        typeof web.ProodShellElement
      >;
      doc.body.appendChild(shell as unknown as Node);

      await waitForCondition(
        () =>
          doc.querySelector(`[data-task-row="${taskA.id}"]`) !== null &&
          esInstances.length === 1,
        "authenticated list and SSE controller ready",
      );

      revoked = true;
      esInstances[0]!.fail();
      return { doc, shell, esInstances, setRevoked: (v: boolean) => { revoked = v; } };
    }

    // 1. Expired session (401)
    const exp = await setupWithMeMode("expired");
    await waitForCondition(
      () =>
        exp.shell.getAuthState() === "unauthenticated" &&
        exp.doc.querySelector("[data-login-form]") !== null,
      "shell transitions to sign-in screen after 401 on SSE error",
    );
    expect(exp.shell.getActiveWorkspaceId()).toBeNull();
    expect(exp.doc.querySelector(`[data-task-row="${taskA.id}"]`)).toBeNull();
    expect(exp.esInstances).toHaveLength(1);
    exp.shell.remove();

    // 2. Removed workspace membership (200 with memberships: [])
    const mem = await setupWithMeMode("removedMembership");
    await waitForCondition(
      () =>
        mem.shell.getActiveWorkspaceId() === null &&
        mem.doc.querySelector(`[data-task-row="${taskA.id}"]`) === null &&
        (mem.doc.body.textContent?.includes("No workspace memberships yet.") ?? false),
      "shell clears revoked workspace view after membership loss on SSE error",
    );
    expect(mem.esInstances).toHaveLength(1);
    mem.shell.remove();
  });

  it("clears stale active workspace projects and tasks immediately when refreshSession switches away from a revoked workspace", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(51));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(52));
    const wksB = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(53));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(54));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(55));
    const statusTodoA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(56));
    const statusTodoB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(57));
    const projectA = makeProject(wksA, projA, statusTodoA, "Alpha Secret");
    const projectB = makeProject(wksB, projB, statusTodoB, "Beta Remaining");
    const taskA = makeTask(wksA, projA, statusTodoA, 60, "Stale Alpha Task");
    const taskB = makeTask(wksB, projB, statusTodoB, 61, "Fresh Beta Task");

    let switched = false;
    let resolveWksBProjects!: () => void;
    const wksBProjectsReady = new Promise<void>((resolve) => {
      resolveWksBProjects = resolve;
    });

    vi.resetModules();
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
    vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
    vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("CustomEvent", win.CustomEvent);
    vi.stubGlobal("customElements", win.customElements);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input.toString();
      const parsed = new URL(raw, "http://127.0.0.1:3000");
      const path = parsed.pathname;
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: { id: userId, email: "alice@example.com", displayName: "Alice" },
          memberships: switched
            ? [
                {
                  membershipId: makeMembershipId(106),
                  workspaceId: wksB,
                  workspaceSlug: "beta",
                  workspaceName: "Beta",
                  role: "admin",
                },
              ]
            : [
                {
                  membershipId: makeMembershipId(105),
                  workspaceId: wksA,
                  workspaceSlug: "alpha",
                  workspaceName: "Alpha",
                  role: "admin",
                },
                {
                  membershipId: makeMembershipId(106),
                  workspaceId: wksB,
                  workspaceSlug: "beta",
                  workspaceName: "Beta",
                  role: "admin",
                },
              ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksB}/projects`) {
        await wksBProjectsReady;
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectB] });
      }
      if (path.endsWith("/settings")) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: path.includes(wksA) ? wksA : wksB,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: "2026-11-28T12:00:00.000Z",
          },
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
      }
      if (path === `/api/v1/projects/${projB}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskB] });
      }
      if (path.endsWith("/dev-settings")) {
        const isA = path.includes(projA);
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: isA ? projectA.statuses : projectB.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const web = await import("@prood/web");
    const shell = doc.createElement("prood-shell") as unknown as InstanceType<
      typeof web.ProodShellElement
    >;
    doc.body.appendChild(shell as unknown as Node);

    await waitForCondition(
      () => doc.querySelector(`[data-task-row="${taskA.id}"]`) !== null,
      "initial Alpha task rendered",
    );

    switched = true;
    const refreshPromise = shell.refreshSession();
    await waitForCondition(
      () => shell.getActiveWorkspaceId() === wksB,
      "activeWorkspaceId switched to Beta while Beta projects are still loading",
    );
    expect(doc.querySelector(`[data-task-row="${taskA.id}"]`)).toBeNull();
    expect(doc.body.textContent).not.toContain("Alpha Secret");

    resolveWksBProjects();
    await refreshPromise;
    await waitForCondition(
      () => doc.querySelector(`[data-task-row="${taskB.id}"]`) !== null,
      "Beta task rendered after load completes",
    );
    shell.remove();
  });
});


async function mountAuthenticatedShell() {
  const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(71));
  const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(72));
  const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(73));
  const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(74));
  const projectA = makeProject(wksA, projA, statusA, "Alpha");
  const taskA = makeTask(wksA, projA, statusA, 75, "Alpha Task");
  const now = "2026-11-28T12:00:00.000Z";

  return mountMockedShell(async (path) => {
    if (path === "/api/v1/me") {
      return jsonResponse({
        contractVersion: CONTRACT_VERSION,
        user: { id: userId, email: "alice@example.com", displayName: "Alice" },
        memberships: [
          {
            membershipId: makeMembershipId(210),
            workspaceId: wksA,
            workspaceSlug: "alpha",
            workspaceName: "Alpha",
            role: "admin",
          },
        ],
      } satisfies MeResponse);
    }
    if (path === `/api/v1/workspaces/${wksA}/projects`) {
      return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
    }
    if (path === `/api/v1/workspaces/${wksA}/settings`) {
      return jsonResponse({
        contractVersion: CONTRACT_VERSION,
        settings: {
          workspaceId: wksA,
          defaultLocale: "en",
          devProjectsEnabled: false,
          timezone: "UTC",
          updatedAt: now,
        } satisfies WorkspaceSettingsDto,
      });
    }
    if (path === `/api/v1/projects/${projA}/tasks`) {
      return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [taskA] });
    }
    if (path.startsWith(`/api/v1/workspaces/${wksA}/tasks/search`)) {
      return jsonResponse({
        contractVersion: CONTRACT_VERSION,
        items: [{ matchKind: "text", task: taskA }],
        nextCursor: null,
      });
    }
    if (path.endsWith("/dev-settings")) {
      return jsonResponse({
        contractVersion: CONTRACT_VERSION,
        allowed: false,
        canManage: true,
        dev: null,
        statuses: projectA.statuses,
      } satisfies ProjectDevSettingsResponse);
    }
    throw new Error(`Unexpected request: GET ${path}`);
  });
}

function dispatchShellKey(
  win: Window,
  init: ConstructorParameters<typeof win.KeyboardEvent>[1],
  overrides: Record<string, unknown> = {},
): void {
  const event = new win.KeyboardEvent("keydown", {
    cancelable: true,
    ...init,
  });
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(event, key, { value });
  }
  win.dispatchEvent(event);
}

function isSearchDialogOpen(doc: Document): boolean {
  return doc.querySelector("[data-search-dialog]")?.hasAttribute("open") ?? false;
}

describe("@prood/web shell header, theme, and IME shortcuts", () => {
  it("does not restart rendering from a workspace snapshot after disconnect", async () => {
    const { doc, shell } = await mountAuthenticatedShell();
    await waitForCondition(() => doc.querySelector("[data-list-add]") !== null, "task list ready");
    const runtime = shell.runtime!;
    const snapshot = runtime["loadWorkspaceData"](shell.getActiveWorkspaceId()!, true);
    shell.remove();
    const render = vi.spyOn(runtime, "render");
    await snapshot;
    expect(render).not.toHaveBeenCalled();
  });

  it("cancels a pending search open when the workspace role changes", async () => {
    const { doc, shell } = await mountAuthenticatedShell();
    await waitForCondition(() => doc.querySelector("[data-list-add]") !== null, "task list ready");
    const runtime = shell.runtime!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(shell, "ensureViewMessages").mockReturnValueOnce(gate);
    const opening = runtime.openSearch();
    const profile = shell.sessionProfile!;
    shell.sessionProfile = {
      ...profile,
      memberships: profile.memberships.map(member => ({ ...member, role: "viewer" })),
    };
    await runtime.applySession(shell.sessionProfile);
    release();
    await opening;
    expect(isSearchDialogOpen(doc)).toBe(false);
    await shell.openSearch();
    expect(isSearchDialogOpen(doc)).toBe(true);
  });

  it("keeps the header on one line and supports light-default manual theme toggling with persistence", async () => {
    const { win, doc } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-theme-toggle]") !== null,
      "theme toggle rendered",
    );

    const shellCss = readFileSync(
      resolve(process.cwd(), "apps/web/src/styles.css"),
      "utf8",
    );
    expect(shellCss).toMatch(/\.prood-header\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(shellCss).not.toContain("prefers-color-scheme");
    expect(shellCss).toContain(':root[data-theme="dark"]');
    expect(shellCss).toContain("color-scheme: light");

    expect(viewsCss).toContain("prood-search-dialog");
    expect(viewsCss).toContain("prood-login-form");

    expect(doc.documentElement.dataset.theme).toBe("light");
    expect(win.localStorage.getItem("prood-theme")).toBeNull();

    const toggle = doc.querySelector<HTMLButtonElement>("[data-theme-toggle]")!;
    expect(toggle.getAttribute("aria-label")).toBe("Switch to dark theme");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    toggle.click();
    await waitForCondition(
      () => doc.documentElement.dataset.theme === "dark",
      "dark theme applied",
    );
    expect(win.localStorage.getItem("prood-theme")).toBe("dark");
    expect(shellCss).toMatch(
      /:root\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark/,
    );
    expect(
      doc.querySelector("[data-theme-toggle]")!.getAttribute("aria-label"),
    ).toBe("Switch to light theme");

    // Re-initialization restores the persisted manual choice rather than the OS default.
    doc.documentElement.dataset.theme = "light";
    applyStoredTheme();
    expect(doc.documentElement.dataset.theme).toBe("dark");

    doc.querySelector<HTMLButtonElement>("[data-theme-toggle]")!.click();
    await waitForCondition(
      () => doc.documentElement.dataset.theme === "light",
      "light theme applied",
    );
    expect(win.localStorage.getItem("prood-theme")).toBe("light");
  });

  it("suppresses Cmd+K, slash, Enter, and Escape while an IME composition is active", async () => {
    const { win, doc, shell } = await mountAuthenticatedShell();
    await waitForCondition(
      () => doc.querySelector('[data-nav-view="list"]') !== null,
      "authenticated shell ready",
    );

    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isEditableTarget(doc.querySelector("[data-theme-toggle]"))).toBe(false);

    dispatchShellKey(win, { key: "/", isComposing: true });
    dispatchShellKey(win, { key: "/" }, { keyCode: 229 });
    dispatchShellKey(win, { key: "k", metaKey: true, isComposing: true });
    await flushUiTicks(4);
    expect(isSearchDialogOpen(doc)).toBe(false);

    dispatchShellKey(win, { key: "/" });
    await waitForCondition(
      () => isSearchDialogOpen(doc),
      "slash opens search outside IME composition",
    );

    const searchInput = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    searchInput.value = "Alpha";
    searchInput.dispatchEvent(new win.Event("input") as unknown as Event);
    await waitForCondition(
      () => doc.querySelector("[data-search-result-id]") !== null,
      "search results loaded",
    );

    searchInput.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        cancelable: true,
      }) as unknown as Event,
    );
    await flushUiTicks(2);
    expect(isSearchDialogOpen(doc)).toBe(true);

    searchInput.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Enter",
        cancelable: true,
      }) as unknown as Event,
    );
    await waitForCondition(
      () => !isSearchDialogOpen(doc),
      "Enter selects a result outside IME composition",
    );

    dispatchShellKey(win, { key: "k", metaKey: true });
    await waitForCondition(
      () => isSearchDialogOpen(doc),
      "Cmd+K opens search outside IME composition",
    );

    const reopenedInput = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    reopenedInput.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Escape",
        isComposing: true,
        cancelable: true,
      }) as unknown as Event,
    );
    await flushUiTicks(2);
    expect(isSearchDialogOpen(doc)).toBe(true);

    reopenedInput.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
      }) as unknown as Event,
    );
    await waitForCondition(
      () => !isSearchDialogOpen(doc),
      "Escape closes search outside IME composition",
    );
    expect(shell.getAuthState()).toBe("authenticated");
  });

  it("ships complete Japanese catalogs and switches the shell locale to ja on demand", async () => {
    expect(Object.keys(shellJaMessages).sort()).toEqual(
      Object.keys(shellEnMessages).sort(),
    );
    expect(Object.keys(viewsJaMessages).sort()).toEqual(
      Object.keys(viewsEnMessages).sort(),
    );
    expect(Object.keys(jaMessages).sort()).toEqual(
      Object.keys({ ...shellEnMessages, ...viewsEnMessages }).sort(),
    );
    for (const value of Object.values(jaMessages)) {
      expect(typeof value).toBe("string");
      expect(value.trim().length).toBeGreaterThan(0);
    }

    const ja = createShellI18n({ locale: "ja" });
    await ja.ready();
    expect(ja.getLocale()).toBe("ja");
    expect(ja.t("nav.list")).toBe("一覧");
    expect(ja.t("settings.saved")).toBe("設定を保存しました。");
    expect(ja.formatTaskCount(2)).toBe("2 件のタスク");

    const { doc, shell } = await mountAuthenticatedShell();
    await waitForCondition(
      () =>
        doc.querySelector('[data-nav-view="list"]') !== null &&
        doc.querySelector("[data-list-add]") !== null,
      "authenticated shell and task list ready",
    );
    doc.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    await shell.setLocale("ja");
    await waitForCondition(
      () =>
        doc.querySelector('[data-nav-view="list"]')?.textContent?.trim() === "一覧" &&
        doc.querySelector<HTMLInputElement>("[data-task-title-input]")?.placeholder ===
          "タスク名を入力...",
      "shell navigation and task list switched to Japanese",
    );
    expect(doc.documentElement.lang).toBe("ja");
    expect(
      doc.querySelector("[data-theme-toggle]")?.textContent?.trim(),
    ).toBe("ライト");
    expect(
      doc.querySelector<HTMLInputElement>("[data-task-title-input]")?.placeholder,
    ).toBe("タスク名を入力...");
  });

  it("lazy-loads the login form for unauthenticated visitors and refreshes to the shell after sign-in", async () => {
    let meCalls = 0;
    const { win, doc, shell } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        meCalls += 1;
        if (meCalls === 1) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        return jsonResponse(sampleProfile());
      }
      if (path === "/api/auth/sign-in/email") {
        return jsonResponse({ token: "session-token" });
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-login-form]") !== null,
      "login form lazily rendered",
    );
    expect(shell.getAuthState()).toBe("unauthenticated");

    const form = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    const email = form.querySelector<HTMLInputElement>('input[name="email"]')!;
    const password = form.querySelector<HTMLInputElement>('input[name="password"]')!;
    email.value = "alice@example.com";
    email.dispatchEvent(new win.Event("input") as unknown as Event);
    password.value = "secret-pass";
    password.dispatchEvent(new win.Event("input") as unknown as Event);
    form.dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () => shell.getAuthState() === "authenticated",
      "shell refreshes after sign-in",
    );
    expect(meCalls).toBe(2);
    expect(doc.querySelector("[data-login-form]")).toBeNull();
    expect(doc.body.textContent).toContain("Signed in as Alice");
    expect(doc.querySelector("[data-theme-toggle]")).not.toBeNull();
  });

  it("builds shell.js from the lightweight shell entry with a build-time views CSS path", () => {
    const entry = readFileSync(
      resolve(process.cwd(), "apps/web/src/shell-entry.ts"),
      "utf8",
    );
    expect(entry).toContain("registerProodShell");
    expect(entry).not.toMatch(
      /from\s+["']\.\/(login-form|clipboard|consent-view)/,
    );

    const buildScript = readFileSync(
      resolve(process.cwd(), "apps/web/build.mjs"),
      "utf8",
    );
    expect(buildScript).toContain("src/shell-entry.ts");
    expect(buildScript).toContain("__PROOD_VIEWS_CSS_PATH__");
    expect(buildScript).not.toContain("window.__PROOD_VIEWS_CSS__");
  });
});

describe("@prood/web login form preservation across theme changes (PR #18 review)", () => {
  it("keeps the same form, input values, and error while toggling the theme", async () => {
    const { win, doc } = await mountMockedShell(async (path) => {
      if (path === "/api/v1/me") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      if (path === "/api/auth/sign-in/email") {
        return jsonResponse({ error: "INVALID_EMAIL_OR_PASSWORD" }, 401);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-login-form]") !== null,
      "login form rendered",
    );

    const form = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    const email = form.querySelector<HTMLInputElement>('input[name="email"]')!;
    const password = form.querySelector<HTMLInputElement>('input[name="password"]')!;
    email.value = "alice@example.com";
    email.dispatchEvent(new win.Event("input") as unknown as Event);
    password.value = "secret-pass";
    password.dispatchEvent(new win.Event("input") as unknown as Event);
    form.dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () =>
        doc.querySelector("[data-auth-feedback]")?.textContent ===
        "Invalid email or password.",
      "sign-in error displayed",
    );

    const formAfterError = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    const emailAfterError = formAfterError.querySelector<HTMLInputElement>(
      'input[name="email"]',
    )!;
    const passwordAfterError = formAfterError.querySelector<HTMLInputElement>(
      'input[name="password"]',
    )!;
    expect(emailAfterError.value).toBe("alice@example.com");
    expect(passwordAfterError.value).toBe("secret-pass");
    expect(doc.querySelector("[data-auth-feedback]")?.textContent).toBe(
      "Invalid email or password.",
    );

    const toggle = doc.querySelector<HTMLButtonElement>("[data-theme-toggle]")!;
    expect(toggle.getAttribute("aria-label")).toBe("Switch to dark theme");
    toggle.click();

    expect(doc.querySelector("[data-login-form]")).toBe(formAfterError);
    expect(
      doc.querySelector<HTMLInputElement>('input[name="email"]')!.value,
    ).toBe("alice@example.com");
    expect(
      doc.querySelector<HTMLInputElement>('input[name="password"]')!.value,
    ).toBe("secret-pass");
    expect(doc.querySelector("[data-auth-feedback]")?.textContent).toBe(
      "Invalid email or password.",
    );

    expect(toggle.getAttribute("data-theme-state")).toBe("dark");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Switch to light theme");
    expect(toggle.textContent).toBe("Dark");
    expect(win.localStorage.getItem("prood-theme")).toBe("dark");

    toggle.click();
    expect(toggle.getAttribute("data-theme-state")).toBe("light");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Switch to dark theme");
    expect(toggle.textContent).toBe("Light");
    expect(win.localStorage.getItem("prood-theme")).toBe("light");
    expect(doc.querySelector("[data-login-form]")).toBe(formAfterError);
  });

  it("keeps an in-flight sign-in attached across theme and locale renders, then resets after sign-out", async () => {
    let meCalls = 0;
    let resolveSignIn!: (response: Response) => void;
    const signInPending = new Promise<Response>((resolve) => {
      resolveSignIn = resolve;
    });

    const { win, doc, shell } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        meCalls += 1;
        if (meCalls === 1) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        return jsonResponse(sampleProfile());
      }
      if (path === "/api/auth/sign-in/email") {
        return signInPending;
      }
      if (path === "/api/auth/sign-out" && init?.method === "POST") {
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-login-form]") !== null,
      "login form rendered",
    );

    const loginHost = doc.querySelector("prood-login-form")!;
    const form = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    const email = form.querySelector<HTMLInputElement>('input[name="email"]')!;
    const password = form.querySelector<HTMLInputElement>('input[name="password"]')!;
    email.value = "alice@example.com";
    email.dispatchEvent(new win.Event("input") as unknown as Event);
    password.value = "secret-pass";
    password.dispatchEvent(new win.Event("input") as unknown as Event);
    form.dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await flushUiTicks(2);

    doc.querySelector<HTMLButtonElement>("[data-theme-toggle]")!.click();
    expect(doc.documentElement.dataset.theme).toBe("dark");

    await shell.setLocale("ja");
    expect(doc.querySelector("prood-login-form")).toBe(loginHost);
    expect(doc.querySelector<HTMLInputElement>('input[name="email"]')!.value).toBe(
      "alice@example.com",
    );

    resolveSignIn(jsonResponse({ token: "session-token" }));
    await waitForCondition(
      () => shell.getAuthState() === "authenticated",
      "shell receives prood-authenticated from the preserved login form",
    );
    expect(meCalls).toBe(2);
    expect(doc.querySelector("[data-login-form]")).toBeNull();

    const signedOut = await shell.signOut();
    expect(signedOut).toBe(true);
    await waitForCondition(
      () => doc.querySelector("[data-login-form]") !== null,
      "a fresh login form is rendered after sign-out",
    );

    expect(doc.querySelector("prood-login-form")).not.toBe(loginHost);
    expect(doc.querySelector<HTMLInputElement>('input[name="email"]')!.value).toBe("");
    expect(
      doc.querySelector<HTMLInputElement>('input[name="password"]')!.value,
    ).toBe("");
    expect(doc.querySelector("[data-auth-feedback]")).toBeNull();
  });
});

describe("@prood/web theme with unavailable localStorage (PR #18 review)", () => {
  it("survives a throwing localStorage getter in helpers and during shell mount", async () => {
    vi.resetModules();
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    const doc = win.document as unknown as Document;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", win.HTMLElement);
    vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
    vi.stubGlobal("HTMLTextAreaElement", win.HTMLTextAreaElement);
    vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
    vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
    vi.stubGlobal("Element", win.Element);
    vi.stubGlobal("Node", win.Node);
    vi.stubGlobal("Event", win.Event);
    vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
    vi.stubGlobal("CustomEvent", win.CustomEvent);
    vi.stubGlobal("customElements", win.customElements);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input.toString();
      const path = new URL(raw, "http://127.0.0.1:3000").pathname;
      if (path === "/api/v1/me") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      throw new Error(`Unexpected request: GET ${path}`);
    });

    const originalStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage access denied", "SecurityError");
      },
    });

    try {
      expect(() => getStoredTheme()).not.toThrow();
      expect(getStoredTheme()).toBeNull();

      expect(() => applyStoredTheme()).not.toThrow();
      expect(applyStoredTheme()).toBe("light");
      expect(doc.documentElement.dataset.theme).toBe("light");

      expect(() => setTheme("dark")).not.toThrow();
      expect(doc.documentElement.dataset.theme).toBe("dark");

      expect(() => toggleTheme()).not.toThrow();
      expect(doc.documentElement.dataset.theme).toBe("light");

      const web = await import("@prood/web");
      const shell = doc.createElement("prood-shell") as unknown as InstanceType<
        typeof web.ProodShellElement
      >;
      expect(() => doc.body.appendChild(shell as unknown as Node)).not.toThrow();

      await waitForCondition(
        () =>
          doc.querySelector("[data-theme-toggle]") !== null &&
          shell.getAuthState() === "unauthenticated",
        "shell mounted without storage access",
      );

      const toggle = doc.querySelector<HTMLButtonElement>("[data-theme-toggle]")!;
      expect(toggle.getAttribute("data-theme-state")).toBe("light");
      expect(() => toggle.click()).not.toThrow();
      expect(doc.documentElement.dataset.theme).toBe("dark");
      expect(toggle.getAttribute("data-theme-state")).toBe("dark");
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      expect(toggle.getAttribute("aria-label")).toBe("Switch to light theme");

      shell.remove();
    } finally {
      if (originalStorage) {
        Object.defineProperty(globalThis, "localStorage", originalStorage);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });
});

describe("@prood/web 12b bootstrap, admin settings, and auth modes", () => {
  it("creates a workspace from the instance-admin empty state and refreshes the session", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(81));
    const wksNew = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(82));
    const now = "2026-11-30T12:00:00.000Z";
    let created = false;
    let meCalls = 0;
    let workspacePosts = 0;

    const { win, doc, shell } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        meCalls += 1;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: {
            id: userId,
            email: "admin@example.com",
            displayName: "Instance Admin",
            isInstanceAdmin: true,
          },
          memberships: created
            ? [
                {
                  membershipId: makeMembershipId(211),
                  workspaceId: wksNew,
                  workspaceSlug: "new-workspace",
                  workspaceName: "New Workspace",
                  role: "admin",
                },
              ]
            : [],
        } satisfies MeResponse);
      }
      if (path === "/api/v1/workspaces" && init?.method === "POST") {
        workspacePosts += 1;
        const body = JSON.parse(String(init.body ?? "{}")) as {
          name?: string;
          slug?: string;
        };
        expect(body.name).toBe("New Workspace");
        expect(body.slug).toBe("new-workspace");
        created = true;
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            workspace: {
              id: wksNew,
              slug: "new-workspace",
              name: "New Workspace",
            },
            membership: { id: makeMembershipId(212), role: "admin" },
            settings: {
              workspaceId: wksNew,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: now,
            } satisfies WorkspaceSettingsDto,
          },
          201,
        );
      }
      if (path === `/api/v1/workspaces/${wksNew}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [] });
      }
      if (path === `/api/v1/workspaces/${wksNew}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksNew,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-create-workspace-form]") !== null,
      "instance admin sees the workspace creation form",
    );
    const nameInput = doc.querySelector<HTMLInputElement>("[data-create-workspace-name]")!;
    const slugInput = doc.querySelector<HTMLInputElement>("[data-create-workspace-slug]")!;
    nameInput.value = "New Workspace";
    nameInput.dispatchEvent(new win.Event("input") as unknown as Event);
    slugInput.value = "new-workspace";
    slugInput.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-create-workspace-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () => meCalls >= 2 && shell.getActiveWorkspaceId() === wksNew,
      "session refreshed and the new workspace activated",
    );
    expect(workspacePosts).toBe(1);
    expect(doc.querySelector("[data-create-workspace-form]")).toBeNull();
    expect(doc.body.textContent).toContain("New Workspace");
  });

  it("manages workspace members, one-time tokens, invitations, and the signup policy", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(83));
    const bobId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(84));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(85));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(86));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(87));
    const invInitial = generateEntityId("inv", 1_795_000_000_000, new Uint8Array(10).fill(88));
    const invCreated = generateEntityId("inv", 1_795_000_000_000, new Uint8Array(10).fill(89));
    const resetToken = "reset-onetime-token-value";
    const inviteToken = "invite-onetime-token-value";
    const now = "2026-11-30T12:00:00.000Z";
    const projectA = makeProject(wksA, projA, statusA, "Admin Project");

    let bobRole: "admin" | "member" | "viewer" = "member";
    let rolePatches = 0;
    let resetPosts = 0;
    let invitePosts = 0;
    let revokeDeletes = 0;
    let policyPatches = 0;
    let signupMode = "invite_only";
    let allowedDomains = ["example.com"];
    const invitations = [
      {
        id: invInitial,
        workspaceId: wksA,
        email: "pending@example.com",
        role: "member",
        invitedBy: userId,
        expiresAt: "2026-12-02T12:00:00.000Z",
        acceptedAt: null,
        acceptedByUserId: null,
        revokedAt: null,
        createdAt: now,
      },
    ];

    const { win, doc } = await mountMockedShell(async (path, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: {
            id: userId,
            email: "alice@example.com",
            displayName: "Alice",
            isInstanceAdmin: true,
          },
          memberships: [
            {
              membershipId: makeMembershipId(213),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path === `/api/v1/projects/${projA}/dev-settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/members` && method === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          workspaceId: wksA,
          members: [
            {
              userId,
              email: "alice@example.com",
              displayName: "Alice",
              role: "admin",
              disabledAt: null,
              createdAt: now,
              updatedAt: now,
            },
            {
              userId: bobId,
              email: "bob@example.com",
              displayName: "Bob",
              role: bobRole,
              disabledAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/members/${bobId}` && method === "PATCH") {
        rolePatches += 1;
        bobRole = (JSON.parse(String(init?.body ?? "{}")) as { role: typeof bobRole }).role;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          member: {
            userId: bobId,
            email: "bob@example.com",
            displayName: "Bob",
            role: bobRole,
            disabledAt: null,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      if (
        path === `/api/v1/workspaces/${wksA}/members/${bobId}/password-reset-token` &&
        method === "POST"
      ) {
        resetPosts += 1;
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            resetTokenId: generateEntityId("prt", 1_795_000_000_000, new Uint8Array(10).fill(90)),
            userId: bobId,
            expiresAt: "2026-11-30T12:30:00.000Z",
            token: resetToken,
          },
          201,
        );
      }
      if (path === `/api/v1/workspaces/${wksA}/invitations` && method === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          workspaceId: wksA,
          invitations,
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/invitations` && method === "POST") {
        invitePosts += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email?: string;
          role?: string;
        };
        expect(body.email).toBe("new@example.com");
        const invitation = {
          id: invCreated,
          workspaceId: wksA,
          email: body.email!,
          role: (body.role ?? "member") as "member",
          invitedBy: userId,
          expiresAt: "2026-12-02T12:00:00.000Z",
          acceptedAt: null,
          acceptedByUserId: null,
          revokedAt: null,
          createdAt: now,
        };
        invitations.push(invitation);
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            invitation,
            token: inviteToken,
          },
          201,
        );
      }
      if (
        path === `/api/v1/workspaces/${wksA}/invitations/${invInitial}` &&
        method === "DELETE"
      ) {
        revokeDeletes += 1;
        const index = invitations.findIndex((inv) => inv.id === invInitial);
        if (index >= 0) invitations.splice(index, 1);
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          invitationId: invInitial,
          revoked: true,
        });
      }
      if (path === "/api/v1/admin/settings/signup-policy" && method === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          policy: { signupMode, allowedDomains, updatedAt: now },
        });
      }
      if (path === "/api/v1/admin/settings/signup-policy" && method === "PATCH") {
        policyPatches += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          signupMode: typeof signupMode;
          allowedDomains?: string[];
        };
        signupMode = body.signupMode;
        allowedDomains = body.allowedDomains ?? allowedDomains;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          policy: { signupMode, allowedDomains, updatedAt: now },
        });
      }
      if (path === `/api/v1/projects/${projA}/members` && method === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          projectId: projA,
          visibility: "workspace",
          members: [
            {
              userId,
              email: "alice@example.com",
              displayName: "Alice",
              workspaceRole: "admin",
              projectRole: "admin",
              effectiveRole: "admin",
              assignable: true,
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "settings navigation ready",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () =>
        doc.querySelector("[data-ws-members-panel]")?.textContent?.includes("Bob") ??
        false,
      "workspace members loaded",
    );

    const bobRow = doc.querySelector(`[data-ws-member-row="${bobId}"]`)!;
    const roleSelect = bobRow.querySelector<HTMLSelectElement>(
      "[data-ws-member-role-select]",
    )!;
    roleSelect.value = "admin";
    roleSelect.dispatchEvent(new win.Event("change") as unknown as Event);
    await waitForCondition(() => rolePatches === 1, "workspace role PATCH sent");
    expect(bobRole).toBe("admin");
    await waitForCondition(
      () =>
        doc.querySelector<HTMLButtonElement>(
          `[data-ws-member-row="${bobId}"] [data-ws-member-reset-token]`,
        )?.disabled === false,
      "workspace role update settled",
    );

    doc
      .querySelector(`[data-ws-member-row="${bobId}"] [data-ws-member-reset-token]`)!
      .dispatchEvent(new win.Event("click") as unknown as Event);
    await waitForCondition(
      () =>
        doc.querySelector("[data-onetime-reset-token]")?.textContent === resetToken,
      "one-time reset token displayed",
    );
    expect(resetPosts).toBe(1);

    await waitForCondition(
      () => doc.querySelector("[data-ws-invitations-panel]") !== null,
      "workspace invitations panel loaded",
    );
    const inviteEmail = doc.querySelector<HTMLInputElement>("[data-invite-email]")!;
    inviteEmail.value = "new@example.com";
    inviteEmail.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-invite-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(
      () =>
        doc.querySelector("[data-onetime-invite-token]")?.textContent === inviteToken,
      "one-time invitation token displayed",
    );
    expect(invitePosts).toBe(1);

    await waitForCondition(
      () => doc.querySelector(`[data-invitation-revoke="${invInitial}"]`) !== null,
      "pending invitation revoke control rendered",
    );
    doc
      .querySelector<HTMLButtonElement>(`[data-invitation-revoke="${invInitial}"]`)!
      .click();
    await waitForCondition(() => revokeDeletes === 1, "invitation revoked");
    await waitForCondition(
      () =>
        doc.querySelector<HTMLButtonElement>("[data-signup-policy-save]")?.disabled ===
        false,
      "invitation revoke settled",
    );

    await waitForCondition(
      () => doc.querySelector("[data-signup-policy-panel] [data-signup-mode]") !== null,
      "signup policy panel loaded",
    );
    const modeSelect = doc.querySelector<HTMLSelectElement>("[data-signup-mode]")!;
    modeSelect.value = "allowed_domains";
    modeSelect.dispatchEvent(new win.Event("change") as unknown as Event);
    const domainsInput = doc.querySelector<HTMLInputElement>("[data-signup-domains]")!;
    domainsInput.value = "example.com, team.example.org";
    domainsInput.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-signup-policy-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(() => policyPatches === 1, "signup policy PATCH sent");
    expect(signupMode).toBe("allowed_domains");
    expect(allowedDomains).toEqual(["example.com", "team.example.org"]);
  });

  it("renders project members and creates a project status with a workspace reload", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(91));
    const otherId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(92));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(93));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(94));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(95));
    const statusNew = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(96));
    const now = "2026-11-30T12:00:00.000Z";
    const projectA = makeProject(wksA, projA, statusA, "Status Project");
    let projectMemberGets = 0;
    let memberPosts = 0;
    let statusPosts = 0;
    let projectGets = 0;

    const { win, doc } = await mountMockedShell(async (path, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: {
            id: userId,
            email: "alice@example.com",
            displayName: "Alice",
            isInstanceAdmin: true,
          },
          memberships: [
            {
              membershipId: makeMembershipId(214),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        projectGets += 1;
        return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA] });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path === `/api/v1/projects/${projA}/dev-settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: projectA.statuses,
        } satisfies ProjectDevSettingsResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/members`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          workspaceId: wksA,
          members: [
            {
              userId,
              email: "alice@example.com",
              displayName: "Alice",
              role: "admin",
              disabledAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/invitations`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          workspaceId: wksA,
          invitations: [],
        });
      }
      if (path === "/api/v1/admin/settings/signup-policy") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          policy: { signupMode: "invite_only", allowedDomains: [], updatedAt: now },
        });
      }
      if (path === `/api/v1/projects/${projA}/members` && method === "GET") {
        projectMemberGets += 1;
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          projectId: projA,
          visibility: "workspace",
          members: [
            {
              userId,
              email: "alice@example.com",
              displayName: "Alice",
              workspaceRole: "admin",
              projectRole: "admin",
              effectiveRole: "admin",
              assignable: true,
            },
          ],
        });
      }
      if (path === `/api/v1/projects/${projA}/members` && method === "POST") {
        memberPosts += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          userId?: string;
          role?: string;
        };
        expect(body.userId).toBe(otherId);
        expect(body.role).toBe("viewer");
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            member: {
              userId: otherId,
              email: "other@example.com",
              displayName: "Other",
              workspaceRole: "member",
              projectRole: "viewer",
              effectiveRole: "viewer",
              assignable: true,
            },
          },
          201,
        );
      }
      if (path === `/api/v1/projects/${projA}/statuses` && method === "POST") {
        statusPosts += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name?: string;
          category?: string;
        };
        expect(body.name).toBe("In review");
        expect(body.category).toBe("in_progress");
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            status: {
              id: statusNew,
              projectId: projA,
              name: body.name,
              category: body.category,
              position: 1,
            },
          },
          201,
        );
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "settings navigation ready",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    await waitForCondition(
      () => projectMemberGets > 0 && doc.querySelector("[data-project-members-panel]") !== null,
      "project members GET issued",
    );
    await waitForCondition(
      () => doc.querySelector("[data-project-statuses-panel]") !== null,
      "project statuses panel rendered",
    );

    const memberInput = doc.querySelector<HTMLInputElement>(
      "[data-project-member-user-id]",
    )!;
    memberInput.value = otherId;
    memberInput.dispatchEvent(new win.Event("input") as unknown as Event);
    const addRole = doc.querySelector<HTMLSelectElement>(
      "[data-project-member-add-role]",
    )!;
    addRole.value = "viewer";
    addRole.dispatchEvent(new win.Event("change") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-project-member-add-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(() => memberPosts === 1, "project member POST sent");
    await waitForCondition(
      () =>
        doc.querySelector<HTMLButtonElement>(
          "[data-project-member-add-submit]",
        )?.disabled === false,
      "project member update settled",
    );

    const statusName = doc.querySelector<HTMLInputElement>(
      "[data-project-status-name]",
    )!;
    expect(statusName.maxLength).toBe(60);
    statusName.value = "In review";
    statusName.dispatchEvent(new win.Event("input") as unknown as Event);
    const category = doc.querySelector<HTMLSelectElement>(
      "[data-project-status-category]",
    )!;
    category.value = "in_progress";
    category.dispatchEvent(new win.Event("change") as unknown as Event);
    const projectsBefore = projectGets;
    doc
      .querySelector<HTMLFormElement>("[data-project-status-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(() => statusPosts === 1, "project status POST sent");
    await waitForCondition(
      () => projectGets > projectsBefore,
      "workspace reloaded after status creation",
    );
  });

  it("submits the bootstrap, invitation, and password-reset modes through the admin API", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(97));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(98));
    const calls: Array<{ path: string; method: string; body: unknown }> = [];

    const { win, doc } = await mountMockedShell(async (path, init) => {
      if (path === "/api/v1/me") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      if (path === "/api/v1/bootstrap/admin" && init?.method === "POST") {
        calls.push({
          path,
          method: init.method,
          body: JSON.parse(String(init.body ?? "{}")),
        });
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            user: {
              id: userId,
              email: "admin@example.com",
              displayName: "Admin",
              isInstanceAdmin: true,
            },
          },
          201,
        );
      }
      if (path === "/api/v1/invitations/accept" && init?.method === "POST") {
        calls.push({
          path,
          method: init.method,
          body: JSON.parse(String(init.body ?? "{}")),
        });
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            workspace: { id: wksA, slug: "ws-a", name: "WS A" },
            membership: { id: makeMembershipId(215), role: "member" },
            user: {
              id: userId,
              email: "invited@example.com",
              displayName: "Invited",
            },
          },
          201,
        );
      }
      if (path === "/api/v1/auth/password-reset/complete" && init?.method === "POST") {
        calls.push({
          path,
          method: init.method,
          body: JSON.parse(String(init.body ?? "{}")),
        });
        return jsonResponse({ contractVersion: CONTRACT_VERSION, reset: true });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector("[data-login-form]") !== null,
      "login form rendered",
    );

    doc
      .querySelector<HTMLButtonElement>('[data-auth-mode-tab="bootstrap"]')!
      .click();
    let form = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    let token = form.querySelector<HTMLInputElement>('input[name="token"]')!;
    let email = form.querySelector<HTMLInputElement>('input[name="email"]')!;
    let name = form.querySelector<HTMLInputElement>('input[name="displayName"]')!;
    let password = form.querySelector<HTMLInputElement>('input[name="password"]')!;
    token.value = "bootstrap-token";
    email.value = "admin@example.com";
    name.value = "Admin";
    password.value = "strong-password";
    form.dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(() => calls.length === 1, "bootstrap POST sent");
    expect(calls[0]!.body).toEqual({
      token: "bootstrap-token",
      email: "admin@example.com",
      displayName: "Admin",
      password: "strong-password",
    });
    await waitForCondition(
      () =>
        doc.querySelector("[data-auth-notice]")?.textContent?.includes(
          "Initial administrator created",
        ) ?? false,
      "bootstrap success notice displayed",
    );

    doc.querySelector<HTMLButtonElement>('[data-auth-mode-tab="invite"]')!.click();
    form = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    token = form.querySelector<HTMLInputElement>('input[name="token"]')!;
    name = form.querySelector<HTMLInputElement>('input[name="displayName"]')!;
    password = form.querySelector<HTMLInputElement>('input[name="password"]')!;
    token.value = "invite-token";
    name.value = "Invited";
    password.value = "invited-password";
    form.dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(() => calls.length === 2, "invitation POST sent");
    expect(calls[1]!.body).toEqual({
      token: "invite-token",
      displayName: "Invited",
      password: "invited-password",
    });
    await waitForCondition(
      () =>
        doc.querySelector("[data-auth-notice]")?.textContent?.includes(
          "Invitation accepted",
        ) ?? false,
      "invitation success notice displayed",
    );

    doc.querySelector<HTMLButtonElement>('[data-auth-mode-tab="reset"]')!.click();
    form = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    token = form.querySelector<HTMLInputElement>('input[name="token"]')!;
    password = form.querySelector<HTMLInputElement>('input[name="password"]')!;
    token.value = "reset-token";
    password.value = "new-password";
    form.dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);
    await waitForCondition(() => calls.length === 3, "password reset POST sent");
    expect(calls[2]!.body).toEqual({
      token: "reset-token",
      newPassword: "new-password",
    });
    await waitForCondition(
      () =>
        doc.querySelector("[data-auth-notice]")?.textContent?.includes(
          "Password reset complete",
        ) ?? false,
      "password reset success notice displayed",
    );
  });
});

describe("@prood/web authenticated invitation acceptance", () => {
  function inviteMembership(workspaceId: WorkspaceId, slug: string, name: string, byte: number) {
    return {
      membershipId: makeMembershipId(byte),
      workspaceId,
      workspaceSlug: slug,
      workspaceName: name,
      role: "member" as const,
    };
  }

  it("keeps the invite token, accepts with the existing session, and refreshes workspace choices", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(111));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(112));
    const wksB = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(113));
    const now = "2026-11-30T12:00:00.000Z";
    let accepted = false;
    let acceptPosts = 0;
    let acceptBody: unknown = null;

    const { win, doc } = await mountMockedShell(
      async (path, init) => {
        if (path === "/api/v1/me") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: { id: userId, email: "member@example.com", displayName: "Member" },
            memberships: accepted
              ? [
                  inviteMembership(wksA, "ws-a", "WS A", 216),
                  inviteMembership(wksB, "ws-b", "WS B", 217),
                ]
              : [inviteMembership(wksA, "ws-a", "WS A", 216)],
          } satisfies MeResponse);
        }
        if (path === "/api/v1/invitations/accept" && init?.method === "POST") {
          acceptPosts += 1;
          acceptBody = JSON.parse(String(init.body ?? "{}"));
          accepted = true;
          return jsonResponse(
            {
              contractVersion: CONTRACT_VERSION,
              workspace: { id: wksB, slug: "ws-b", name: "WS B" },
              membership: { id: makeMembershipId(218), role: "member" },
              user: {
                id: userId,
                email: "member@example.com",
                displayName: "Member",
              },
            },
            201,
          );
        }
        if (path === `/api/v1/workspaces/${wksA}/projects`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [] });
        }
        if (path === `/api/v1/workspaces/${wksA}/settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            settings: {
              workspaceId: wksA,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: now,
            } satisfies WorkspaceSettingsDto,
          });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
      },
      "http://127.0.0.1:3000/invite?token=inv-token-123",
    );

    await waitForCondition(
      () => doc.querySelector("[data-authenticated-invite-form]") !== null,
      "authenticated invite form rendered",
    );
    expect(win.location.pathname).toBe("/invite");
    expect(win.location.search).toBe("?token=inv-token-123");
    const tokenInput = doc.querySelector<HTMLInputElement>("[data-auth-invite-token]")!;
    expect(tokenInput.value).toBe("inv-token-123");

    doc
      .querySelector<HTMLFormElement>("[data-authenticated-invite-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(() => acceptPosts === 1, "invitation accepted");
    expect(acceptBody).toEqual({ token: "inv-token-123" });

    await waitForCondition(
      () =>
        win.location.pathname === "/" &&
        Array.from(doc.querySelectorAll<HTMLOptionElement>("[data-workspace-select] option"))
          .some((option) => option.value === wksB),
      "URL reset and the new workspace appears in the selector",
    );
    expect(doc.querySelector("[data-authenticated-invite-form]")).toBeNull();
  });

  it("keeps the invite screen and shows a translated error when acceptance is rejected", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(121));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(122));
    let acceptPosts = 0;

    const { win, doc } = await mountMockedShell(
      async (path, init) => {
        if (path === "/api/v1/me") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: { id: userId, email: "member@example.com", displayName: "Member" },
            memberships: [inviteMembership(wksA, "ws-a", "WS A", 219)],
          } satisfies MeResponse);
        }
        if (path === "/api/v1/invitations/accept" && init?.method === "POST") {
          acceptPosts += 1;
          return jsonResponse(
            {
              contractVersion: CONTRACT_VERSION,
              error: {
                code: "FORBIDDEN",
                messageKey: "error.invitationInvalid",
                message: "Invalid invitation",
              },
            },
            403,
          );
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
      },
      "http://127.0.0.1:3000/invite?token=bad-token",
    );

    await waitForCondition(
      () => doc.querySelector("[data-authenticated-invite-form]") !== null,
      "authenticated invite form rendered",
    );
    const tokenInput = doc.querySelector<HTMLInputElement>("[data-auth-invite-token]")!;
    expect(tokenInput.value).toBe("bad-token");
    doc
      .querySelector<HTMLFormElement>("[data-authenticated-invite-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () =>
        doc
          .querySelector("[data-auth-invite-feedback]")
          ?.textContent?.includes("invalid") ?? false,
      "invitation rejection error rendered",
    );
    expect(acceptPosts).toBe(1);
    expect(doc.querySelector("[data-authenticated-invite-form]")).not.toBeNull();
    expect(win.location.pathname).toBe("/invite");
    expect(win.location.search).toBe("?token=bad-token");
  });

  it("clears /invite?token=... after anonymous invitation acceptance so subsequent sign-in opens the workspace", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(131));
    const wksNew = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(132));
    const now = "2026-11-30T12:00:00.000Z";
    let signedIn = false;
    let acceptPosts = 0;

    const { win, doc } = await mountMockedShell(
      async (path, init) => {
        if (path === "/api/v1/me") {
          if (!signedIn) {
            return jsonResponse(
              {
                contractVersion: CONTRACT_VERSION,
                error: {
                  code: "UNAUTHORIZED",
                  messageKey: "error.unauthorized",
                  message: "Unauthorized",
                },
              },
              401,
            );
          }
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: { id: userId, email: "newbie@example.com", displayName: "Newbie" },
            memberships: [inviteMembership(wksNew, "ws-new", "WS New", 220)],
          } satisfies MeResponse);
        }
        if (path === "/api/v1/bootstrap/status") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            initialized: true,
            signupMode: "invite_only",
          });
        }
        if (path === "/api/v1/invitations/accept" && init?.method === "POST") {
          acceptPosts += 1;
          return jsonResponse(
            {
              contractVersion: CONTRACT_VERSION,
              workspace: { id: wksNew, slug: "ws-new", name: "WS New" },
              membership: { id: makeMembershipId(220), role: "member" },
              user: {
                id: userId,
                email: "newbie@example.com",
                displayName: "Newbie",
              },
            },
            201,
          );
        }
        if (path === "/api/auth/sign-in/email" && init?.method === "POST") {
          signedIn = true;
          return jsonResponse({ user: { id: userId, email: "newbie@example.com" } });
        }
        if (path === `/api/v1/workspaces/${wksNew}/projects`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [] });
        }
        if (path === `/api/v1/workspaces/${wksNew}/settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            settings: {
              workspaceId: wksNew,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: now,
            } satisfies WorkspaceSettingsDto,
          });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
      },
      "http://127.0.0.1:3000/invite?token=new-user-token",
    );

    await waitForCondition(
      () => doc.querySelector<HTMLInputElement>('[data-login-form] input[name="token"]') !== null,
      "anonymous invite form rendered",
    );
    const inviteForm = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    expect(inviteForm.querySelector<HTMLInputElement>('input[name="token"]')!.value).toBe(
      "new-user-token",
    );
    inviteForm.querySelector<HTMLInputElement>('input[name="displayName"]')!.value = "Newbie";
    inviteForm.querySelector<HTMLInputElement>('input[name="password"]')!.value =
      "newbie-password-123";
    inviteForm.dispatchEvent(
      new win.Event("submit", { cancelable: true }) as unknown as Event,
    );

    await waitForCondition(
      () =>
        acceptPosts === 1 &&
        win.location.pathname === "/" &&
        win.location.search === "" &&
        doc.querySelector<HTMLInputElement>('[data-login-form] input[name="email"]')?.value ===
          "newbie@example.com",
      "anonymous invite accepted and URL cleared to /",
    );

    const signInForm = doc.querySelector<HTMLFormElement>("[data-login-form]")!;
    signInForm.querySelector<HTMLInputElement>('input[name="password"]')!.value =
      "newbie-password-123";
    signInForm.dispatchEvent(
      new win.Event("submit", { cancelable: true }) as unknown as Event,
    );

    await waitForCondition(
      () =>
        doc.querySelector("[data-workspace-select]") !== null &&
        doc.querySelector("[data-authenticated-invite-form]") === null,
      "signed-in user lands directly on the workspace shell instead of /invite",
    );
  });

  it("upserts implicit project members via POST when changing role and preserves admin tokens & form drafts across shell rerenders", async () => {
    const adminId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(141));
    const implicitUserId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(142));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(143));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(144));
    const statusTodo = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(145));
    const now = "2026-11-30T12:00:00.000Z";
    let upsertCalls: Array<{ userId?: string; role?: string }> = [];
    let patchCalls = 0;
    let implicitPromoted = false;
    let invitePosts = 0;

    const { win, doc } = await mountMockedShell(async (path, init) => {
      const method = init?.method ?? "GET";
      if (path === "/api/v1/me") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          user: {
            id: adminId,
            email: "admin@example.com",
            displayName: "Admin",
            isInstanceAdmin: true,
          },
          memberships: [
            {
              membershipId: makeMembershipId(221),
              workspaceId: wksA,
              workspaceSlug: "ws-a",
              workspaceName: "WS A",
              role: "admin",
            },
          ],
        } satisfies MeResponse);
      }
      if (path === `/api/v1/workspaces/${wksA}/projects`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          projects: [
            {
              id: projA,
              workspaceId: wksA,
              kind: "general",
              visibility: "workspace",
              name: "Workspace Visible",
              description: "",
              myRole: "admin",
              statuses: [
                {
                  id: statusTodo,
                  projectId: projA,
                  name: "Todo",
                  category: "todo",
                  position: 0,
                },
              ],
              archivedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          settings: {
            workspaceId: wksA,
            defaultLocale: "en",
            devProjectsEnabled: false,
            timezone: "UTC",
            updatedAt: now,
          } satisfies WorkspaceSettingsDto,
        });
      }
      if (path === `/api/v1/projects/${projA}/tasks`) {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
      }
      if (path === `/api/v1/projects/${projA}/dev-settings`) {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          allowed: false,
          canManage: true,
          dev: null,
          statuses: [
            {
              id: statusTodo,
              projectId: projA,
              name: "Todo",
              category: "todo",
              position: 0,
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/members` && method === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          members: [
            {
              membershipId: makeMembershipId(221),
              workspaceId: wksA,
              userId: adminId,
              email: "admin@example.com",
              displayName: "Admin",
              role: "admin",
              disabledAt: null,
              isInstanceAdmin: true,
              createdAt: now,
            },
            {
              membershipId: makeMembershipId(222),
              workspaceId: wksA,
              userId: implicitUserId,
              email: "implicit@example.com",
              displayName: "Implicit Member",
              role: "member",
              disabledAt: null,
              isInstanceAdmin: false,
              createdAt: now,
            },
          ],
        });
      }
      if (path === `/api/v1/workspaces/${wksA}/invitations` && method === "GET") {
        return jsonResponse({ contractVersion: CONTRACT_VERSION, invitations: [] });
      }
      if (path === `/api/v1/workspaces/${wksA}/invitations` && method === "POST") {
        invitePosts += 1;
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            token: "one-time-invite-secret-token",
            invitation: {
              id: generateEntityId("inv", 1_795_000_000_000, new Uint8Array(10).fill(146)),
              workspaceId: wksA,
              email: "fresh@example.com",
              role: "member",
              invitedBy: adminId,
              expiresAt: now,
              acceptedAt: null,
              revokedAt: null,
              createdAt: now,
            },
          },
          201,
        );
      }
      if (path === "/api/v1/admin/settings/signup-policy" && method === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          policy: {
            signupMode: "invite_only",
            allowedDomains: [],
            updatedAt: now,
          },
        });
      }
      if (path === `/api/v1/projects/${projA}/members` && method === "GET") {
        return jsonResponse({
          contractVersion: CONTRACT_VERSION,
          members: [
            {
              userId: implicitUserId,
              email: "implicit@example.com",
              displayName: "Implicit Member",
              workspaceRole: "member",
              projectRole: implicitPromoted ? "admin" : null,
              effectiveRole: implicitPromoted ? "admin" : "member",
            },
          ],
        });
      }
      if (path === `/api/v1/projects/${projA}/members` && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          userId?: string;
          role?: string;
        };
        upsertCalls.push(body);
        implicitPromoted = true;
        return jsonResponse(
          {
            contractVersion: CONTRACT_VERSION,
            member: {
              userId: implicitUserId,
              email: "implicit@example.com",
              displayName: "Implicit Member",
              workspaceRole: "member",
              projectRole: body.role ?? "admin",
              effectiveRole: body.role ?? "admin",
            },
          },
          201,
        );
      }
      if (
        path === `/api/v1/projects/${projA}/members/${implicitUserId}` &&
        method === "PATCH"
      ) {
        patchCalls += 1;
        return jsonResponse({ error: "should not patch implicit member" }, 404);
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    await waitForCondition(
      () => doc.querySelector('[data-nav-view="settings"]') !== null,
      "settings nav ready",
    );
    doc.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();

    await waitForCondition(
      () =>
        doc.querySelector<HTMLSelectElement>(
          `[data-project-member-row="${implicitUserId}"] [data-project-member-role-select]`,
        ) !== null,
      "implicit project member row rendered",
    );

    // 1) Implicit project member has no Remove button (shows implicit badge instead)
    //    and changing their role must use POST upsert, not PATCH.
    expect(
      doc.querySelector(
        `[data-project-member-row="${implicitUserId}"] [data-project-member-remove]`,
      ),
    ).toBeNull();
    expect(
      doc.querySelector(
        `[data-project-member-row="${implicitUserId}"] [data-project-member-implicit]`,
      ),
    ).not.toBeNull();

    const roleSelect = doc.querySelector<HTMLSelectElement>(
      `[data-project-member-row="${implicitUserId}"] [data-project-member-role-select]`,
    )!;
    roleSelect.value = "admin";
    roleSelect.dispatchEvent(new win.Event("change") as unknown as Event);

    await waitForCondition(() => upsertCalls.length === 1, "implicit member upserted via POST");
    expect(patchCalls).toBe(0);
    expect(upsertCalls[0]).toEqual({ userId: implicitUserId, role: "admin" });
    await waitForCondition(
      () =>
        doc.querySelector(
          `[data-project-member-row="${implicitUserId}"] [data-project-member-remove]`,
        ) !== null,
      "explicit member now shows Remove button",
    );

    // 2) Create an invitation token and type a draft workspace name, then force a shell rerender.
    const inviteEmail = doc.querySelector<HTMLInputElement>("[data-invite-email]")!;
    inviteEmail.value = "fresh@example.com";
    inviteEmail.dispatchEvent(new win.Event("input") as unknown as Event);
    doc
      .querySelector<HTMLFormElement>("[data-invite-form]")!
      .dispatchEvent(new win.Event("submit", { cancelable: true }) as unknown as Event);

    await waitForCondition(
      () =>
        invitePosts === 1 &&
        doc.querySelector("[data-onetime-invite-token]")?.textContent ===
          "one-time-invite-secret-token",
      "one-time invite token displayed",
    );

    const wsNameInput = doc.querySelector<HTMLInputElement>("[data-create-workspace-name]")!;
    wsNameInput.value = "Draft Workspace Name";
    wsNameInput.dispatchEvent(new win.Event("input") as unknown as Event);

    // Trigger a shell rerender (e.g., theme toggle / shell.render()) while staying in settings.
    const themeToggle = doc.querySelector<HTMLButtonElement>("[data-theme-toggle]")!;
    themeToggle.click();

    expect(doc.querySelector("[data-onetime-invite-token]")?.textContent).toBe(
      "one-time-invite-secret-token",
    );
    expect(
      doc.querySelector<HTMLInputElement>("[data-create-workspace-name]")?.value,
    ).toBe("Draft Workspace Name");

    // 3) Receiving a refresh signal (e.g., from realtime membership event) refreshes
    //    cached projectMembers while STILL preserving the one-time token and form draft.
    implicitPromoted = false;
    doc.dispatchEvent(new win.Event("prood:admin-refresh") as unknown as Event);
    await waitForCondition(
      () =>
        doc
          .querySelector<HTMLSelectElement>(
            `[data-project-member-row="${implicitUserId}"] [data-project-member-role-select]`,
          )
          ?.getAttribute("data-project-member-role") === "",
      "cached project members refreshed after prood:admin-refresh",
    );
    expect(doc.querySelector("[data-onetime-invite-token]")?.textContent).toBe(
      "one-time-invite-secret-token",
    );
    expect(
      doc.querySelector<HTMLInputElement>("[data-create-workspace-name]")?.value,
    ).toBe("Draft Workspace Name");
  });

  it("refreshes session memberships when realtime emits workspace.member.updated", async () => {
    const { createShellRealtimeController } = await import(
      "../../apps/web/src/realtime.js"
    );
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(151));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(152));
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const OriginalEventSource = globalThis.EventSource;
    class FakeEventSource {
      readyState = 1;
      constructor(_url: string) {}
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }
      close() {
        this.readyState = 2;
      }
    }
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

    let refreshCount = 0;
    let reloadCount = 0;
    try {
      const controller = createShellRealtimeController({
        getActiveWorkspaceId: () => wksA,
        getActiveProjectId: () => projA,
        getTasks: () => [],
        setTasks: () => undefined,
        pushPendingEvent: () => undefined,
        reloadWorkspace: () => {
          reloadCount += 1;
        },
        reloadProject: () => undefined,
        refreshSession: () => {
          refreshCount += 1;
        },
        formatTaskNotice: (title) => title,
      });
      controller.connect(wksA);

      for (const listener of listeners.get("change") ?? []) {
        listener({
          lastEventId: "1:1",
          data: JSON.stringify({
            cursor: "1:1",
            workspaceId: wksA,
            projectId: null,
            eventType: "workspace.member.updated",
            targetType: "user",
            targetId: "usr_test",
          }),
        });
      }
      expect(refreshCount).toBe(1);
      expect(reloadCount).toBe(0);

      for (const listener of listeners.get("change") ?? []) {
        listener({
          lastEventId: "1:2",
          data: JSON.stringify({
            cursor: "1:2",
            workspaceId: wksA,
            projectId: projA,
            eventType: "project.updated",
            targetType: "project",
            targetId: projA,
          }),
        });
      }
      expect(refreshCount).toBe(1);
      expect(reloadCount).toBe(1);

      controller.close();
    } finally {
      (globalThis as unknown as { EventSource: unknown }).EventSource =
        OriginalEventSource;
    }
  });

  it("ignores superseded section responses after SSE invalidation (4818676595)", async () => {
    const userId = generateEntityId("usr", 1_795_000_000_000, new Uint8Array(10).fill(1));
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(2));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(3));
    const projB = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(4));
    const statusA = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(5));
    const statusB = generateEntityId("sts", 1_795_000_000_000, new Uint8Array(10).fill(6));
    const secB = generateEntityId("sec", 1_795_000_000_000, new Uint8Array(10).fill(7));
    const projectA = makeProject(wksA, projA, statusA, "Project Alpha");
    const projectB = makeProject(wksA, projB, statusB, "Project Beta");
    const taskB = makeTask(wksA, projB, statusB, 91, "Beta Cross-Project Task");

    const staleSection = {
      id: secB,
      workspaceId: wksA,
      projectId: projB,
      name: "Stale Beta Section",
      sortOrder: "a",
      version: 1,
      createdBy: userId,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const freshSection = {
      ...staleSection,
      name: "Fresh Beta Section",
      version: 2,
    };

    const listeners = new Map<string, Array<(event: { data: string; lastEventId?: string }) => void>>();
    const OriginalEventSource = (globalThis as unknown as { EventSource?: unknown }).EventSource;
    class FakeEventSource {
      readyState = 1;
      constructor(public readonly url: string) {}
      addEventListener(type: string, cb: (event: { data: string; lastEventId?: string }) => void) {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      }
      close() {
        this.readyState = 2;
      }
    }
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

    let resolveStaleSections!: (res: Response) => void;
    const staleSectionsDeferred = new Promise<Response>((resolve) => {
      resolveStaleSections = resolve;
    });
    let projBSectionCalls = 0;

    try {
      const { doc, shell } = await mountMockedShell(async (path) => {
        if (path === "/api/v1/me") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: { id: userId, email: "alice@example.com", displayName: "Alice" },
            memberships: [
              {
                membershipId: makeMembershipId(191),
                workspaceId: wksA,
                workspaceSlug: "ws-a",
                workspaceName: "WS A",
                role: "admin",
              },
            ],
          } satisfies MeResponse);
        }
        if (path === `/api/v1/workspaces/${wksA}/projects`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, projects: [projectA, projectB] });
        }
        if (path === `/api/v1/workspaces/${wksA}/settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            settings: {
              workspaceId: wksA,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: "2026-11-28T12:00:00.000Z",
            } satisfies WorkspaceSettingsDto,
          });
        }
        if (path === `/api/v1/projects/${projA}/tasks`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] });
        }
        if (path === `/api/v1/projects/${projA}/sections`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, sections: [] });
        }
        if (path === `/api/v1/projects/${projB}/sections`) {
          projBSectionCalls += 1;
          if (projBSectionCalls === 1) {
            return staleSectionsDeferred;
          }
          return jsonResponse({ contractVersion: CONTRACT_VERSION, sections: [freshSection] });
        }
        if (path === `/api/v1/tasks/${taskB.id}`) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, task: taskB });
        }
        if (path.endsWith("/members")) {
          return jsonResponse({ contractVersion: CONTRACT_VERSION, members: [] });
        }
        if (path.endsWith("/dev-settings")) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            allowed: false,
            canManage: true,
            dev: null,
            statuses: path.includes(projA) ? projectA.statuses : projectB.statuses,
          } satisfies ProjectDevSettingsResponse);
        }
        throw new Error(`Unexpected request: GET ${path}`);
      });

      await waitForCondition(
        () => shell.getActiveProjectId() === projA && (listeners.get("change")?.length ?? 0) > 0,
        "initial project and SSE listener ready",
      );

      await shell.openTaskPane(taskB.id);
      await waitForCondition(
        () => projBSectionCalls === 1 && doc.querySelector("[data-task-pane-section]") !== null,
        "initial sections request in flight for non-active project",
      );

      for (const listener of listeners.get("change") ?? []) {
        listener({
          lastEventId: "1:1",
          data: JSON.stringify({
            cursor: "1:1",
            workspaceId: wksA,
            projectId: projB,
            eventType: "project.section.updated",
            targetType: "project_section",
            targetId: secB,
          }),
        });
      }

      await waitForCondition(
        () =>
          projBSectionCalls >= 2 &&
          doc.querySelector("[data-task-pane-section]")?.textContent?.includes("Fresh Beta Section") === true,
        "forced reload populated fresh section",
      );

      // Superseded initial response resolves after forced reload; must not overwrite cache or UI.
      resolveStaleSections(
        jsonResponse({ contractVersion: CONTRACT_VERSION, sections: [staleSection] }),
      );
      await flushUiTicks(8);
      const callsBeforeReopen = projBSectionCalls;

      expect(doc.querySelector("[data-task-pane-section]")?.textContent).toContain("Fresh Beta Section");
      expect(doc.querySelector("[data-task-pane-section]")?.textContent).not.toContain("Stale Beta Section");

      // Reopening the pane reuses the uncorrupted cache without extra fetches.
      doc.querySelector<HTMLButtonElement>("[data-task-pane-close]")!.click();
      await waitForCondition(
        () => doc.querySelector("[data-task-pane]") === null,
        "task pane closed",
      );
      await shell.openTaskPane(taskB.id);
      await waitForCondition(
        () => doc.querySelector("[data-task-pane-section]") !== null,
        "task pane reopened",
      );
      expect(projBSectionCalls).toBe(callsBeforeReopen);
      expect(doc.querySelector("[data-task-pane-section]")?.textContent).toContain("Fresh Beta Section");
      expect(doc.querySelector("[data-task-pane-section]")?.textContent).not.toContain("Stale Beta Section");
    } finally {
      (globalThis as unknown as { EventSource: unknown }).EventSource =
        OriginalEventSource;
    }
  });
});
