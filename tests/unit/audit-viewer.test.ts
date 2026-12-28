import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
import {
  CONTRACT_VERSION,
  type AuditEventDto,
  type AuditEventsSearchResponse,
  type AuditViewerScopeResponse,
  type MeResponse,
  type ProjectDevSettingsResponse,
  type ProjectDto,
  type WorkspaceSettingsDto,
} from "@prood/contracts";
import type {
  ProjectId,
  StatusId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n, renderAuditViewer } from "@prood/web";

const WKS_A = "wks_01aaaaaaaaaaaaaaaaaaaaaaaa" as WorkspaceId;
const WKS_B = "wks_01bbbbbbbbbbbbbbbbbbbbbbbb" as WorkspaceId;
const PRJ_PUBLIC = "prj_01aaaaaaaaaaaaaaaaaaaaaaaa" as ProjectId;
const PRJ_PRIVATE = "prj_01bbbbbbbbbbbbbbbbbbbbbbbb" as ProjectId;
const USR_ADMIN = "usr_01aaaaaaaaaaaaaaaaaaaaaaaa";
const USR_MCP = "usr_01bbbbbbbbbbbbbbbbbbbbbbbb";
const USR_VIEWER = "usr_01cccccccccccccccccccccccc";
const NOW = "2026-11-30T12:00:00.000Z";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function installDom(url = "http://127.0.0.1:3000/") {
  const win = new Window({ url });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", win.HTMLSelectElement);
  vi.stubGlobal("HTMLAnchorElement", win.HTMLAnchorElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("CustomEvent", win.CustomEvent);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  return win;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeScope(
  overrides: Partial<AuditViewerScopeResponse> = {},
): AuditViewerScopeResponse {
  return {
    workspaceId: WKS_A,
    role: "workspace_admin",
    canViewWorkspaceEvents: true,
    allowedProjects: [
      { id: PRJ_PUBLIC, name: "Public project", visibility: "workspace" },
      { id: PRJ_PRIVATE, name: "Private project", visibility: "private" },
    ],
    retracedConfigured: true,
    viewerTokenTtlSeconds: 300,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<AuditEventDto> = {}): AuditEventDto {
  return {
    id: "rte_1",
    eventId: "evt_1",
    action: "task.created",
    crud: "c",
    occurredAt: NOW,
    receivedAt: NOW,
    outcome: "succeeded",
    channel: "web",
    actorId: USR_ADMIN,
    actorName: "Workspace Admin",
    actorType: "user",
    isAnonymous: false,
    targetType: "task",
    targetId: "tsk_01aaaaaaaaaaaaaaaaaaaaaaaa",
    reasonCode: null,
    scopeKind: "project",
    workspaceId: WKS_A,
    projectId: PRJ_PUBLIC,
    groupId: `ws:${WKS_A}:prj:${PRJ_PUBLIC}`,
    fields: {},
    ...overrides,
  };
}

function makeSearchResponse(
  events: AuditEventDto[],
  options: {
    hasMore?: boolean;
    nextCursor?: string | null;
    workspaceId?: WorkspaceId;
    projectId?: ProjectId | null;
    role?: "workspace_admin" | "project_admin";
  } = {},
): AuditEventsSearchResponse {
  return {
    events,
    totalCount: events.length,
    hasMore: options.hasMore ?? false,
    nextCursor: options.nextCursor ?? null,
    scope: {
      workspaceId: options.workspaceId ?? WKS_A,
      projectId: options.projectId ?? null,
      role: options.role ?? "workspace_admin",
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 4000) {
    if (predicate()) return;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function eventsIn(element: ParentNode): Element[] {
  return Array.from(element.querySelectorAll("[data-audit-event-id]"));
}

function exportHref(element: ParentNode, format: "json" | "csv"): string {
  const selector =
    format === "json" ? "[data-audit-export-json]" : "[data-audit-export-csv]";
  const anchor = element.querySelector<HTMLAnchorElement>(selector);
  expect(anchor, `missing ${format} export link`).not.toBeNull();
  return anchor!.getAttribute("href") ?? "";
}

describe("@prood/web audit viewer", () => {
  it("renders workspace-admin events with channel/outcome badges, filters, and export URLs", async () => {
    installDom();
    const i18n = createI18n({ locale: "en" });
    const eventRequests: URL[] = [];
    const webEvent = makeEvent();
    const mcpEvent = makeEvent({
      id: "rte_mcp",
      eventId: "evt_mcp",
      action: "task.started",
      channel: "mcp",
      actorId: USR_MCP,
      actorName: "MCP Client",
    });
    const automationEvent = makeEvent({
      id: "rte_auto",
      eventId: "evt_auto",
      action: "automation.applied",
      channel: "automation",
      actorId: "system:automation",
      actorName: null,
      targetType: "rule",
      targetId: "rule-1",
    });
    const deniedEvent = makeEvent({
      id: "rte_denied",
      eventId: "evt_denied",
      action: "workspace.settings.update",
      outcome: "denied",
      actorId: USR_VIEWER,
      actorName: "Viewer",
      targetType: "workspace",
      targetId: WKS_A,
      reasonCode: "FORBIDDEN",
    });

    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input), "http://127.0.0.1:3000");
      if (url.pathname.endsWith("/audit/export")) return new Response(null, { status: 400 });
      if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/scope`) {
        return jsonResponse(makeScope());
      }
      if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/events`) {
        eventRequests.push(url);
        if (url.searchParams.get("q") === "task.started") {
          return jsonResponse(
            makeSearchResponse([mcpEvent], { projectId: PRJ_PUBLIC }),
          );
        }
        if (url.searchParams.get("projectId") === PRJ_PUBLIC) {
          return jsonResponse(
            makeSearchResponse([webEvent], { projectId: PRJ_PUBLIC }),
          );
        }
        return jsonResponse(
          makeSearchResponse([webEvent, mcpEvent, automationEvent, deniedEvent]),
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    };

    const viewer = renderAuditViewer({
      i18n,
      workspaceId: WKS_A,
      activeProjectId: null,
      fetcher,
    });
    document.body.append(viewer.element);

    await waitForCondition(
      () => eventsIn(viewer.element).length === 4,
      "workspace admin events",
    );

    const channels = Array.from(
      viewer.element.querySelectorAll("[data-audit-channel]"),
    ).map((node) => node.getAttribute("data-audit-channel"));
    expect(channels).toEqual(["web", "mcp", "automation", "web"]);
    const outcomes = Array.from(
      viewer.element.querySelectorAll("[data-audit-outcome]"),
    ).map((node) => node.getAttribute("data-audit-outcome"));
    expect(outcomes).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
      "denied",
    ]);
    expect(viewer.element.textContent).toContain("MCP");
    expect(viewer.element.textContent).toContain("Automation");
    expect(viewer.element.textContent).toContain(USR_MCP);
    expect(viewer.element.textContent).toContain("FORBIDDEN");
    expect(viewer.element.textContent).toContain("300");

    const scopeSelect = viewer.element.querySelector<HTMLSelectElement>(
      "[data-audit-scope-select]",
    )!;
    expect(Array.from(scopeSelect.options).map((option) => option.value)).toEqual(
      ["workspace", PRJ_PUBLIC, PRJ_PRIVATE],
    );

    const link = viewer.element.querySelector<HTMLAnchorElement>("[data-audit-export-csv]")!;
    const click = new Event("click", { cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await waitForCondition(
      () => /Narrow the date|期間や条件/.test(viewer.element.textContent ?? ""),
      "export limit guidance",
    );
    const initialJson = new URL(
      exportHref(viewer.element, "json"),
      "http://127.0.0.1:3000",
    );
    expect(initialJson.pathname).toBe(
      `/api/v1/workspaces/${WKS_A}/audit/export`,
    );
    expect(initialJson.searchParams.get("format")).toBe("json");
    expect(initialJson.searchParams.get("projectId")).toBeNull();

    const form = viewer.element.querySelector<HTMLFormElement>(
      "[data-audit-filters]",
    )!;
    viewer.element.querySelector<HTMLInputElement>("[data-audit-q]")!.value =
      "task.started";
    viewer.element.querySelector<HTMLInputElement>("[data-audit-action]")!.value =
      "task.started";
    viewer.element.querySelector<HTMLSelectElement>(
      "[data-audit-channel-filter]",
    )!.value = "mcp";
    viewer.element.querySelector<HTMLSelectElement>(
      "[data-audit-outcome-filter]",
    )!.value = "denied";
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );

    await waitForCondition(
      () => eventRequests.length >= 2,
      "filtered audit request",
    );
    const filtered = eventRequests.at(-1)!;
    expect(filtered.searchParams.get("q")).toBe("task.started");
    expect(filtered.searchParams.get("action")).toBe("task.started");
    expect(filtered.searchParams.get("channel")).toBe("mcp");
    expect(filtered.searchParams.get("outcome")).toBe("denied");

    await waitForCondition(
      () => eventsIn(viewer.element).length === 1,
      "filtered audit rows",
    );
    const filteredJson = new URL(
      exportHref(viewer.element, "json"),
      "http://127.0.0.1:3000",
    );
    const filteredCsv = new URL(
      exportHref(viewer.element, "csv"),
      "http://127.0.0.1:3000",
    );
    for (const link of [filteredJson, filteredCsv]) {
      expect(link.searchParams.get("q")).toBe("task.started");
      expect(link.searchParams.get("action")).toBe("task.started");
      expect(link.searchParams.get("channel")).toBe("mcp");
      expect(link.searchParams.get("outcome")).toBe("denied");
    }
    expect(filteredCsv.searchParams.get("format")).toBe("csv");

    const filteredScopeSelect = viewer.element.querySelector<HTMLSelectElement>(
      "[data-audit-scope-select]",
    )!;
    filteredScopeSelect.value = PRJ_PUBLIC;
    filteredScopeSelect.dispatchEvent(new Event("change", { bubbles: true }));

    await waitForCondition(
      () =>
        eventRequests.some(
          (request) => request.searchParams.get("projectId") === PRJ_PUBLIC,
        ),
      "project-scoped audit request",
    );
    await waitForCondition(
      () => eventsIn(viewer.element).length === 1,
      "project-scoped audit rows",
    );
    const projectJson = new URL(
      exportHref(viewer.element, "json"),
      "http://127.0.0.1:3000",
    );
    expect(projectJson.searchParams.get("projectId")).toBe(PRJ_PUBLIC);
    expect(projectJson.searchParams.get("format")).toBe("json");
  });

  it("appends the next cursor page without duplicating events", async () => {
    installDom();
    const i18n = createI18n({ locale: "en" });
    const eventRequests: URL[] = [];
    const first = makeEvent({ id: "rte_1", eventId: "evt_1" });
    const second = makeEvent({ id: "rte_2", eventId: "evt_2" });
    const third = makeEvent({ id: "rte_3", eventId: "evt_3" });

    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input), "http://127.0.0.1:3000");
      if (url.pathname.endsWith("/audit/scope")) {
        return jsonResponse(makeScope());
      }
      if (url.pathname.endsWith("/audit/events")) {
        eventRequests.push(url);
        if (url.searchParams.get("cursor") === "cursor-2") {
          return jsonResponse(makeSearchResponse([third]));
        }
        return jsonResponse(
          makeSearchResponse([first, second], {
            hasMore: true,
            nextCursor: "cursor-2",
          }),
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const viewer = renderAuditViewer({
      i18n,
      workspaceId: WKS_A,
      activeProjectId: null,
      fetcher,
    });
    document.body.append(viewer.element);

    await waitForCondition(
      () => eventsIn(viewer.element).length === 2,
      "initial page",
    );
    expect(
      viewer.element.querySelector("[data-audit-load-more]"),
    ).not.toBeNull();

    viewer.element
      .querySelector<HTMLButtonElement>("[data-audit-load-more]")!
      .click();

    await waitForCondition(
      () => eventsIn(viewer.element).length === 3,
      "appended page",
    );
    const cursorRequest = eventRequests.find(
      (request) => request.searchParams.get("cursor") === "cursor-2",
    );
    expect(cursorRequest).toBeDefined();
    const ids = eventsIn(viewer.element).map((row) =>
      row.getAttribute("data-audit-event-id"),
    );
    expect(ids).toEqual(["evt_1", "evt_2", "evt_3"]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(
      viewer.element.querySelector("[data-audit-load-more]"),
    ).toBeNull();
  });

  it("limits project admins to allowed projects and never offers the workspace scope", async () => {
    installDom();
    const i18n = createI18n({ locale: "en" });
    const eventRequests: URL[] = [];
    const scope = makeScope({
      role: "project_admin",
      canViewWorkspaceEvents: false,
      allowedProjects: [
        { id: PRJ_PUBLIC, name: "Public project", visibility: "workspace" },
      ],
    });

    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input), "http://127.0.0.1:3000");
      if (url.pathname.endsWith("/audit/scope")) {
        return jsonResponse(scope);
      }
      if (url.pathname.endsWith("/audit/events")) {
        eventRequests.push(url);
        return jsonResponse(
          makeSearchResponse([makeEvent()], {
            projectId: PRJ_PUBLIC,
            role: "project_admin",
          }),
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const viewer = renderAuditViewer({
      i18n,
      workspaceId: WKS_A,
      activeProjectId: PRJ_PRIVATE,
      fetcher,
    });
    document.body.append(viewer.element);

    await waitForCondition(
      () => eventsIn(viewer.element).length === 1,
      "project admin events",
    );

    const scopeSelect = viewer.element.querySelector<HTMLSelectElement>(
      "[data-audit-scope-select]",
    )!;
    expect(Array.from(scopeSelect.options).map((option) => option.value)).toEqual(
      [PRJ_PUBLIC],
    );
    expect(scopeSelect.value).toBe(PRJ_PUBLIC);
    expect(
      Array.from(scopeSelect.options).some(
        (option) => option.value === "workspace",
      ),
    ).toBe(false);
    expect(eventRequests[0]?.searchParams.get("projectId")).toBe(PRJ_PUBLIC);

    const jsonUrl = new URL(
      exportHref(viewer.element, "json"),
      "http://127.0.0.1:3000",
    );
    expect(jsonUrl.searchParams.get("projectId")).toBe(PRJ_PUBLIC);
  });

  it("shows a permission message for a 403 scope response", async () => {
    installDom();
    const i18n = createI18n({ locale: "en" });
    const fetcher: typeof fetch = async () =>
      jsonResponse({ error: { code: "FORBIDDEN" } }, 403);

    const viewer = renderAuditViewer({
      i18n,
      workspaceId: WKS_A,
      activeProjectId: null,
      fetcher,
    });
    document.body.append(viewer.element);

    await waitForCondition(
      () => viewer.element.querySelector("[data-audit-error]") !== null,
      "forbidden message",
    );
    expect(viewer.element.textContent).toContain("permission");
  });

  it("shows the not-configured message and skips event requests when Retraced is disabled", async () => {
    installDom();
    const i18n = createI18n({ locale: "en" });
    let eventRequests = 0;
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input), "http://127.0.0.1:3000");
      if (url.pathname.endsWith("/audit/scope")) {
        return jsonResponse(
          makeScope({
            role: "project_admin",
            canViewWorkspaceEvents: false,
            retracedConfigured: false,
            allowedProjects: [],
          }),
        );
      }
      if (url.pathname.endsWith("/audit/events")) {
        eventRequests += 1;
        return jsonResponse(makeSearchResponse([]));
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const viewer = renderAuditViewer({
      i18n,
      workspaceId: WKS_A,
      activeProjectId: null,
      fetcher,
    });
    document.body.append(viewer.element);

    await waitForCondition(
      () => viewer.element.querySelector("[data-audit-not-configured]") !== null,
      "not configured message",
    );
    expect(viewer.element.textContent).toContain("not configured");
    expect(eventRequests).toBe(0);
  });

  it("builds CSP-safe DOM without inline style or on* handler attributes", async () => {
    installDom();
    const i18n = createI18n({ locale: "en" });
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input), "http://127.0.0.1:3000");
      if (url.pathname.endsWith("/audit/scope")) {
        return jsonResponse(makeScope());
      }
      if (url.pathname.endsWith("/audit/events")) {
        return jsonResponse(makeSearchResponse([makeEvent()]));
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const viewer = renderAuditViewer({
      i18n,
      workspaceId: WKS_A,
      activeProjectId: null,
      fetcher,
    });
    document.body.append(viewer.element);
    await waitForCondition(
      () => eventsIn(viewer.element).length === 1,
      "CSP audit rows",
    );

    const allNodes = [viewer.element, ...viewer.element.querySelectorAll("*")];
    for (const node of allNodes) {
      expect(node.hasAttribute("style")).toBe(false);
      for (const attribute of Array.from(node.attributes)) {
        expect(attribute.name.startsWith("on")).toBe(false);
      }
    }
  });

  it("does not let a late response from a previous workspace overwrite the current view", async () => {
    installDom();
    const i18n = createI18n({ locale: "en" });
    let resolveWorkspaceA!: (response: Response) => void;
    const workspaceAEvents = new Promise<Response>((resolveResponse) => {
      resolveWorkspaceA = resolveResponse;
    });

    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input), "http://127.0.0.1:3000");
      if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/scope`) {
        return jsonResponse(makeScope());
      }
      if (url.pathname === `/api/v1/workspaces/${WKS_B}/audit/scope`) {
        return jsonResponse(
          makeScope({
            workspaceId: WKS_B,
            allowedProjects: [
              {
                id: PRJ_PUBLIC,
                name: "B project",
                visibility: "workspace",
              },
            ],
          }),
        );
      }
      if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/events`) {
        return workspaceAEvents;
      }
      if (url.pathname === `/api/v1/workspaces/${WKS_B}/audit/events`) {
        return jsonResponse(
          makeSearchResponse(
            [
              makeEvent({
                id: "rte_b",
                eventId: "evt_b",
                workspaceId: WKS_B,
                projectId: PRJ_PUBLIC,
              }),
            ],
            { workspaceId: WKS_B },
          ),
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const viewer = renderAuditViewer({
      i18n,
      workspaceId: WKS_A,
      activeProjectId: null,
      fetcher,
    });
    document.body.append(viewer.element);

    viewer.setContext({ workspaceId: WKS_B, activeProjectId: null });
    await waitForCondition(
      () => eventsIn(viewer.element).length === 1,
      "workspace B rows",
    );
    expect(
      eventsIn(viewer.element)[0]?.getAttribute("data-audit-event-id"),
    ).toBe("evt_b");

    resolveWorkspaceA(
      jsonResponse(
        makeSearchResponse([
          makeEvent({ id: "rte_a", eventId: "evt_a" }),
        ]),
      ),
    );
    await new Promise((resolveTick) => setTimeout(resolveTick, 30));

    const ids = eventsIn(viewer.element).map((row) =>
      row.getAttribute("data-audit-event-id"),
    );
    expect(ids).toEqual(["evt_b"]);
  });
});

describe("audit viewer shell integration and shell chunk isolation", () => {
  it("loads ?view=audit dynamically and renders the audit view", async () => {
    vi.resetModules();
    const win = installDom(
      `http://127.0.0.1:3000/?workspace=${WKS_A}&project=${PRJ_PUBLIC}&view=audit`,
    );
    const doc = win.document as unknown as Document;
    const statusId = "sts_01aaaaaaaaaaaaaaaaaaaaaaaa" as StatusId;
    const project: ProjectDto = {
      id: PRJ_PUBLIC,
      workspaceId: WKS_A,
      name: "Public project",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      archivedAt: null,
      deletedAt: null,
      version: 1,
      visibility: "workspace",
      kind: "general",
      createdAt: NOW,
      updatedAt: NOW,
      myRole: "admin",
      devSettings: null,
      statuses: [
        {
          id: statusId,
          projectId: PRJ_PUBLIC,
          name: "To Do",
          category: "todo",
          position: 0,
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === "/api/v1/me") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: {
              id: USR_ADMIN,
              email: "admin@example.com",
              displayName: "Admin",
            },
            memberships: [
              {
                membershipId: "mbr_01aaaaaaaaaaaaaaaaaaaaaaaa",
                workspaceId: WKS_A,
                workspaceSlug: "ws-a",
                workspaceName: "WS A",
                role: "admin",
              },
            ],
          } satisfies MeResponse);
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/projects`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            projects: [project],
          });
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            settings: {
              workspaceId: WKS_A,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: NOW,
            } satisfies WorkspaceSettingsDto,
          });
        }
        if (url.pathname === `/api/v1/projects/${PRJ_PUBLIC}/tasks`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            tasks: [],
          });
        }
        if (url.pathname === `/api/v1/projects/${PRJ_PUBLIC}/dev-settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            allowed: false,
            canManage: true,
            dev: null,
            statuses: project.statuses,
          } satisfies ProjectDevSettingsResponse);
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/scope`) {
          return jsonResponse(makeScope());
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/events`) {
          return jsonResponse(makeSearchResponse([makeEvent()]));
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );
    vi.stubGlobal("localStorage", win.localStorage);
    vi.stubGlobal("customElements", win.customElements);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });

    const web = await import("@prood/web");
    const shell = doc.createElement("prood-shell") as unknown as InstanceType<
      typeof web.ProodShellElement
    >;
    doc.body.appendChild(shell as unknown as Node);

    await waitForCondition(
      () => doc.querySelector("[data-audit-viewer]") !== null,
      "audit viewer mounted through shell",
    );
    await waitForCondition(
      () => doc.querySelectorAll("[data-audit-event-id]").length === 1,
      "shell audit events",
    );

    expect(shell.getActiveView()).toBe("audit");
    expect(
      doc
        .querySelector('[data-nav-view="audit"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
    expect(doc.body.textContent).toContain("Audit log");
    expect(doc.body.textContent).toContain("task.created");
  });

  it("refreshes the cached audit viewer when leaving and reopening the audit view", async () => {
    vi.resetModules();
    const win = installDom(
      `http://127.0.0.1:3000/?workspace=${WKS_A}&project=${PRJ_PUBLIC}&view=audit`,
    );
    const doc = win.document as unknown as Document;
    vi.stubGlobal("localStorage", win.localStorage);
    vi.stubGlobal("customElements", win.customElements);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });

    const statusId = "sts_01aaaaaaaaaaaaaaaaaaaaaaaa" as StatusId;
    const project: ProjectDto = {
      id: PRJ_PUBLIC,
      workspaceId: WKS_A,
      name: "Public project",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      archivedAt: null,
      deletedAt: null,
      version: 1,
      visibility: "workspace",
      kind: "general",
      createdAt: NOW,
      updatedAt: NOW,
      myRole: "admin",
      devSettings: null,
      statuses: [
        {
          id: statusId,
          projectId: PRJ_PUBLIC,
          name: "To Do",
          category: "todo",
          position: 0,
        },
      ],
    };

    let scopeAttempts = 0;
    let eventsAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1:3000");
        if (url.pathname === "/api/v1/me") {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            user: {
              id: USR_ADMIN,
              email: "admin@example.com",
              displayName: "Admin",
            },
            memberships: [
              {
                membershipId: "mbr_01aaaaaaaaaaaaaaaaaaaaaaaa",
                workspaceId: WKS_A,
                workspaceSlug: "ws-a",
                workspaceName: "WS A",
                role: "admin",
              },
            ],
          } satisfies MeResponse);
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/projects`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            projects: [project],
          });
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            settings: {
              workspaceId: WKS_A,
              defaultLocale: "en",
              devProjectsEnabled: false,
              timezone: "UTC",
              updatedAt: NOW,
            } satisfies WorkspaceSettingsDto,
          });
        }
        if (url.pathname === `/api/v1/projects/${PRJ_PUBLIC}/tasks`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            tasks: [],
          });
        }
        if (url.pathname === `/api/v1/projects/${PRJ_PUBLIC}/dev-settings`) {
          return jsonResponse({
            contractVersion: CONTRACT_VERSION,
            allowed: false,
            canManage: true,
            dev: null,
            statuses: project.statuses,
          } satisfies ProjectDevSettingsResponse);
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/scope`) {
          scopeAttempts += 1;
          if (scopeAttempts === 1) {
            return jsonResponse(
              { code: "AUDIT_UNAVAILABLE", messageKey: "error.auditUnavailable" },
              503,
            );
          }
          return jsonResponse(makeScope());
        }
        if (url.pathname === `/api/v1/workspaces/${WKS_A}/audit/events`) {
          eventsAttempts += 1;
          const events =
            eventsAttempts === 1
              ? [makeEvent({ id: "rte_first", eventId: "evt_first", action: "task.created" })]
              : [
                  makeEvent({ id: "rte_second", eventId: "evt_second", action: "task.started" }),
                  makeEvent({ id: "rte_first", eventId: "evt_first", action: "task.created" }),
                ];
          return jsonResponse(makeSearchResponse(events));
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      }),
    );

    const web = await import("@prood/web");
    const shell = doc.createElement("prood-shell") as unknown as InstanceType<
      typeof web.ProodShellElement
    >;
    doc.body.appendChild(
      shell as unknown as Parameters<typeof doc.body.appendChild>[0],
    );

    const clickNav = (view: string): void => {
      const btn = doc.querySelector(
        `[data-nav-view="${view}"]`,
      ) as unknown as HTMLElement | null;
      expect(btn, `nav button ${view}`).not.toBeNull();
      btn!.click();
    };

    // Initial open fails with 503.
    await waitForCondition(
      () =>
        doc.querySelector("[data-audit-viewer] [role='alert']") !== null &&
        scopeAttempts === 1,
      "initial audit scope error",
    );

    // Switch away to List, then reopen Audit: viewer must refresh and recover.
    clickNav("list");
    expect(shell.getActiveView()).toBe("list");

    clickNav("audit");
    expect(shell.getActiveView()).toBe("audit");

    await waitForCondition(
      () =>
        scopeAttempts === 2 &&
        doc.querySelectorAll("[data-audit-event-id]").length === 1,
      "recovered audit events after reopening",
    );
    expect(doc.body.textContent).toContain("task.created");

    // Leave and return again: newly recorded events must be fetched.
    clickNav("list");
    clickNav("audit");

    await waitForCondition(
      () =>
        scopeAttempts === 3 &&
        doc.querySelectorAll("[data-audit-event-id]").length === 2,
      "fresh audit events on subsequent reopen",
    );
    expect(doc.body.textContent).toContain("task.started");
  });

  it("keeps audit-viewer code out of the eager shell graph and separates its lazy chunk", () => {
    const metafilePath = resolve(process.cwd(), "apps/web/dist/metafile.json");
    const metafile = JSON.parse(readFileSync(metafilePath, "utf8")) as {
      inputs: Record<string, { imports?: unknown[] }>;
      outputs: Record<
        string,
        {
          entryPoint?: string;
          imports?: Array<{ path?: string; kind?: string }>;
          inputs?: Record<string, { bytesInOutput?: number }>;
        }
      >;
    };
    const outputs = metafile.outputs;
    const shellEntryKey = Object.keys(outputs).find((key) =>
      outputs[key]?.entryPoint?.endsWith("src/shell-entry.ts"),
    );
    expect(shellEntryKey, "shell entry output").toBeDefined();

    const visited = new Set<string>([shellEntryKey!]);
    const queue = [shellEntryKey!];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const imported of outputs[current]?.imports ?? []) {
        if (
          imported.kind !== "dynamic-import" &&
          imported.path &&
          !visited.has(imported.path)
        ) {
          visited.add(imported.path);
          queue.push(imported.path);
        }
      }
    }

    const eagerInputs = new Set<string>();
    for (const key of visited) {
      for (const inputPath of Object.keys(outputs[key]?.inputs ?? {})) {
        eagerInputs.add(inputPath.replace(/\\/g, "/"));
      }
    }
    const isAuditViewer = (inputPath: string) =>
      inputPath === "src/audit-viewer.ts" ||
      inputPath.endsWith("/src/audit-viewer.ts");

    expect([...eagerInputs].some(isAuditViewer)).toBe(false);

    const auditOutputs = Object.keys(outputs).filter((key) =>
      Object.keys(outputs[key]?.inputs ?? {})
        .map((inputPath) => inputPath.replace(/\\/g, "/"))
        .some(isAuditViewer),
    );
    expect(auditOutputs.length).toBeGreaterThan(0);
    expect(auditOutputs.every((key) => !visited.has(key))).toBe(true);

    const allInputs = new Set<string>();
    for (const key of Object.keys(metafile.inputs)) {
      allInputs.add(key.replace(/\\/g, "/"));
    }
    for (const output of Object.values(outputs)) {
      for (const inputPath of Object.keys(output.inputs ?? {})) {
        allInputs.add(inputPath.replace(/\\/g, "/"));
      }
    }
    expect(
      [...allInputs].some((inputPath) =>
        inputPath.includes("@prood/integration-retraced"),
      ),
    ).toBe(false);
  });
});
