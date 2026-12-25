import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  type PortfolioDto,
  type PortfolioRollupResponse,
  type ProjectDto,
  type WorkspaceWorkloadResponse,
} from "@prood/contracts";
import {
  computeCapacityUtilization,
  isPortfolioColor,
  validatePortfolioDescription,
  validatePortfolioName,
  validateUserCapacityInput,
  type PortfolioId,
  type ProjectId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createI18n, shellEnMessages, viewsEnMessages } from "@prood/web";
import {
  renderPortfoliosView,
  type PortfoliosViewApi,
} from "../../apps/web/src/portfolios-view.js";

function makeI18n() {
  return createI18n({
    locale: "en",
    catalogs: {
      en: { ...shellEnMessages, ...viewsEnMessages },
    },
  });
}

function makeProject(id: string, name: string, archivedAt: string | null = null): ProjectDto {
  return {
    id: id as ProjectId,
    workspaceId: "wks_01" as WorkspaceId,
    kind: "general",
    visibility: "workspace",
    name,
    description: "",
    color: "blue",
    icon: null,
    projectStatus: "on_track",
    archivedAt,
    deletedAt: null,
    version: 1,
    statuses: [],
    devSettings: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
  };
}

function makePortfolio(overrides: Partial<PortfolioDto> = {}): PortfolioDto {
  return {
    id: "ptf_01" as PortfolioId,
    workspaceId: "wks_01" as WorkspaceId,
    name: "Core Initiatives",
    description: "Cross-team roadmap",
    color: "indigo",
    ownerUserId: "usr_admin" as UserId,
    ownerDisplayName: "Admin User",
    projectIds: ["prj_01" as ProjectId, "prj_02" as ProjectId],
    projectCount: 2,
    version: 1,
    createdBy: "usr_admin" as UserId,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

function makeRollup(portfolio: PortfolioDto): PortfolioRollupResponse {
  return {
    contractVersion: CONTRACT_VERSION,
    portfolio,
    asOfDate: "2026-12-08",
    includeSubtasks: true,
    totals: {
      projectCount: 2,
      totalTasks: 9,
      openTasks: 5,
      completedTasks: 4,
      overdueTasks: 2,
      avgProgress: 52,
      completionPct: 44.4,
      statusBreakdown: {
        on_track: 1,
        at_risk: 1,
        off_track: 0,
        on_hold: 0,
        complete: 0,
        dropped: 0,
        unset: 0,
      },
    },
    projects: [
      {
        projectId: "prj_01" as ProjectId,
        name: "Platform Core",
        visibility: "workspace",
        color: "blue",
        icon: null,
        projectStatus: "on_track",
        archivedAt: null,
        totalTasks: 5,
        openTasks: 3,
        completedTasks: 2,
        overdueTasks: 1,
        avgProgress: 60,
        completionPct: 40,
        dueBucketCounts: {
          overdue: 1,
          today: 1,
          next_7_days: 1,
          later: 0,
          none: 0,
        },
      },
      {
        projectId: "prj_02" as ProjectId,
        name: "Web Shell",
        visibility: "workspace",
        color: "emerald",
        icon: null,
        projectStatus: "at_risk",
        archivedAt: null,
        totalTasks: 4,
        openTasks: 2,
        completedTasks: 2,
        overdueTasks: 1,
        avgProgress: 44,
        completionPct: 50,
        dueBucketCounts: {
          overdue: 1,
          today: 0,
          next_7_days: 1,
          later: 0,
          none: 0,
        },
      },
    ],
  };
}

function makeWorkload(): WorkspaceWorkloadResponse {
  return {
    contractVersion: CONTRACT_VERSION,
    workspaceId: "wks_01" as WorkspaceId,
    portfolioId: null,
    period: "this_week",
    asOfDate: "2026-12-08",
    includeSubtasks: true,
    projectCount: 2,
    totalOpenTasks: 7,
    totalCompletedTasks: 4,
    unassignedOpenTasks: 1,
    unassignedTotalTasks: 1,
    overloadedMemberCount: 1,
    members: [
      {
        userId: "usr_admin" as UserId,
        displayName: "Admin User",
        role: "admin",
        weeklyCapacityTasks: 4,
        weeklyCapacityHours: 16,
        defaultTaskHours: 4,
        capacityVersion: 2,
        totalTasks: 6,
        openTasks: 5,
        completedTasks: 1,
        overdueTasks: 1,
        dueTodayTasks: 1,
        dueNext7DaysTasks: 2,
        estimatedHours: 20,
        utilizationPct: 125,
        overloaded: true,
        byProject: [
          {
            projectId: "prj_01" as ProjectId,
            projectName: "Platform Core",
            totalTasks: 6,
            openTasks: 5,
            completedTasks: 1,
            overdueTasks: 1,
          },
        ],
      },
      {
        userId: "usr_member" as UserId,
        displayName: "Regular Member",
        role: "member",
        weeklyCapacityTasks: 10,
        weeklyCapacityHours: 40,
        defaultTaskHours: 4,
        capacityVersion: 0,
        totalTasks: 4,
        openTasks: 1,
        completedTasks: 3,
        overdueTasks: 0,
        dueTodayTasks: 0,
        dueNext7DaysTasks: 1,
        estimatedHours: 4,
        utilizationPct: 10,
        overloaded: false,
        byProject: [],
      },
    ],
  };
}

function setupHappyDom() {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  return win;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Stage 5B PR 39 — Portfolios & Capacity domain helpers", () => {
  it("validates colors, portfolio names, descriptions, and capacity inputs", () => {
    expect(isPortfolioColor("blue")).toBe(true);
    expect(isPortfolioColor("slate")).toBe(true);
    expect(isPortfolioColor("neon")).toBe(false);
    expect(isPortfolioColor(42)).toBe(false);

    expect(validatePortfolioName("  Core Roadmap  ")).toBe("Core Roadmap");
    expect(validatePortfolioName("   ")).toBeNull();
    expect(validatePortfolioName("a".repeat(101))).toBeNull();

    expect(validatePortfolioDescription(undefined)).toBe("");
    expect(validatePortfolioDescription("  Summary  ")).toBe("Summary");
    expect(validatePortfolioDescription("a".repeat(501))).toBeNull();

    expect(
      validateUserCapacityInput({
        weeklyCapacityTasks: 8,
        weeklyCapacityHours: 32.5,
        defaultTaskHours: 2.5,
      }),
    ).toEqual({
      ok: true,
      weeklyCapacityTasks: 8,
      weeklyCapacityHours: 32.5,
      defaultTaskHours: 2.5,
    });
    expect(
      validateUserCapacityInput({
        weeklyCapacityTasks: 0,
        weeklyCapacityHours: 40,
      }),
    ).toEqual({ ok: false });
    expect(
      validateUserCapacityInput({
        weeklyCapacityTasks: 5,
        weeklyCapacityHours: 200,
      }),
    ).toEqual({ ok: false });
    expect(
      validateUserCapacityInput({
        weeklyCapacityTasks: 5,
        weeklyCapacityHours: 20,
        defaultTaskHours: 0.1,
      }),
    ).toEqual({ ok: false });
  });

  it("computes capacity utilization and overload flags accurately", () => {
    // 5 tasks * 4h = 20h -> max(5/10, 20/40) = 50% (balanced)
    expect(computeCapacityUtilization(5, 10, 40, 4)).toEqual({
      estimatedHours: 20,
      utilizationPct: 50,
      overloaded: false,
    });

    // Trigger overload via task cap (5 > 4) even if hour cap not exceeded (10h <= 20h)
    expect(computeCapacityUtilization(5, 4, 20, 2)).toEqual({
      estimatedHours: 10,
      utilizationPct: 125,
      overloaded: true,
    });

    // Trigger overload via hour cap (3 * 8h = 24h > 20h) even if task cap not exceeded (3 <= 5)
    expect(computeCapacityUtilization(3, 5, 20, 8)).toEqual({
      estimatedHours: 24,
      utilizationPct: 120,
      overloaded: true,
    });

    // Boundary: exact 100% is balanced, not overloaded
    expect(computeCapacityUtilization(4, 4, 16, 4)).toEqual({
      estimatedHours: 16,
      utilizationPct: 100,
      overloaded: false,
    });
  });
});

describe("Stage 5B PR 39 — PortfoliosViewController lazy UI", () => {
  it("drops prior role results and ignores a delayed aggregate for the same actor", async () => {
    setupHappyDom();
    const portfolio = makePortfolio();
    const context = { workspaceId: portfolio.workspaceId, userId: "usr_admin" as UserId, projects: [] };
    const restricted = makeRollup(portfolio);
    restricted.projects = restricted.projects.slice(1);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    const ctrl = renderPortfoliosView({
      ...context, workspaceRole: "admin", i18n: makeI18n(),
      api: {
        listPortfolios: async workspaceId => ({
          ok: true, data: { contractVersion: CONTRACT_VERSION, workspaceId, portfolios: [portfolio] },
        }),
        getPortfolioRollup: async () => {
          const read = ++reads;
          if (read === 2) await pending;
          return { ok: true, data: read < 3 ? makeRollup(portfolio) : restricted };
        },
      },
    });
    document.body.append(ctrl.element);
    await vi.waitFor(() => expect(ctrl.element.textContent).toContain("Platform Core"));
    ctrl.refresh({ silent: true });
    await vi.waitFor(() => expect(reads).toBe(2));

    ctrl.setContext({ ...context, workspaceRole: "viewer" });
    expect(ctrl.element.textContent).not.toContain("Platform Core");
    expect(ctrl.element.querySelector("[data-pf-investment]")).toBeNull();
    await vi.waitFor(() => expect(ctrl.element.textContent).toContain("Web Shell"));
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ctrl.element.textContent).not.toContain("Platform Core");
    expect(ctrl.element.querySelector("[data-pf-admin-id]")).toBeNull();
    ctrl.destroy();
  });

  it("isolates a new draft from a pending create after permission loss and restoration", async () => {
    setupHappyDom();
    const first = makePortfolio();
    const created = makePortfolio({ id: "ptf_02" as PortfolioId, name: "Old request" });
    const context = { workspaceId: first.workspaceId, userId: "usr_admin" as UserId, projects: [] };
    const onRouteChange = vi.fn();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const ctrl = renderPortfoliosView({
      ...context, workspaceRole: "admin", i18n: makeI18n(), onRouteChange,
      api: {
        listPortfolios: async workspaceId => ({
          ok: true, data: { contractVersion: CONTRACT_VERSION, workspaceId, portfolios: [first] },
        }),
        getPortfolioRollup: async () => ({ ok: true, data: makeRollup(first) }),
        createPortfolio: async () => {
          await pending;
          return { ok: true, data: { contractVersion: CONTRACT_VERSION, portfolio: created } };
        },
      },
    });
    document.body.append(ctrl.element);
    const openDraft = async (text: string) => {
      await vi.waitFor(() => expect(ctrl.element.textContent).toContain("Platform Core"));
      ctrl.element.querySelector<HTMLButtonElement>('[data-testid="portfolio-new-btn"]')!.click();
      const input = ctrl.element.querySelector<HTMLInputElement>("#prood-portfolio-name-input")!;
      expect(input.disabled).toBe(false);
      expect(input.value).toBe("");
      input.value = text;
      input.dispatchEvent(new Event("input"));
      return input;
    };
    await openDraft("Old request");
    ctrl.element.querySelector('[data-testid="portfolio-create-form"]')!.dispatchEvent(new Event("submit"));
    expect(ctrl.element.querySelector<HTMLInputElement>("#prood-portfolio-name-input")!.disabled).toBe(true);
    ctrl.setContext({ ...context, workspaceRole: "viewer" });
    expect(ctrl.element.querySelector("#prood-portfolio-name-input")).toBeNull();
    ctrl.setContext({ ...context, workspaceRole: "admin" });
    const current = await openDraft("Current draft");
    current.focus();
    onRouteChange.mockClear();
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ctrl.routeScope.id).toBe(first.id);
    expect(onRouteChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(current);
    expect(current.value).toBe("Current draft");
    ctrl.destroy();
  });

  it("keeps the new portfolio's project selection when the previous portfolio save resolves", async () => {
    setupHappyDom();
    const first = makePortfolio();
    const second = makePortfolio({ id: "ptf_02" as PortfolioId, name: "Other scope" });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const ctrl = renderPortfoliosView({
      workspaceId: first.workspaceId, workspaceRole: "admin", userId: "usr_admin" as UserId,
      projects: [makeProject("prj_01", "Platform Core"), makeProject("prj_02", "Web Shell")],
      i18n: makeI18n(),
      api: {
        listPortfolios: async workspaceId => ({
          ok: true, data: { contractVersion: CONTRACT_VERSION, workspaceId, portfolios: [first, second] },
        }),
        getPortfolioRollup: async (_, id) => ({ ok: true, data: makeRollup(id === first.id ? first : second) }),
        setPortfolioProjects: async () => {
          await pending;
          return { ok: true, data: { contractVersion: CONTRACT_VERSION, portfolio: { ...first, version: 2 } } };
        },
      },
    });
    document.body.append(ctrl.element);
    const edit = () => ctrl.element.querySelector<HTMLButtonElement>(".prood-portfolios-detail-actions button")!;
    const checkbox = () => ctrl.element.querySelector<HTMLInputElement>('.prood-portfolios-edit-projects input[type="checkbox"]')!;
    await vi.waitFor(() => expect(ctrl.element.textContent).toContain("Platform Core"));
    edit().click();
    ctrl.element.querySelector<HTMLButtonElement>(".prood-portfolios-edit-projects .prood-btn-primary")!.click();
    expect(edit().disabled).toBe(true);
    ctrl.element.querySelector<HTMLButtonElement>('[data-portfolio-id="ptf_02"]')!.click();
    await vi.waitFor(() => expect(ctrl.element.textContent).toContain("Platform Core"));
    expect(edit().disabled).toBe(false);
    edit().click();
    expect(checkbox().checked).toBe(true);
    checkbox().click();
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ctrl.routeScope.id).toBe(second.id);
    expect(checkbox().checked).toBe(false);
    ctrl.destroy();
  });

  it("renders portfolio rollup, supports create + project drill-down, and toggles workload capacity edits", async () => {
    setupHappyDom();
    const pf1 = makePortfolio();
    const projects = [
      makeProject("prj_01", "Platform Core"),
      makeProject("prj_02", "Web Shell"),
    ];

    const portfoliosList = [pf1];
    const onSelectProject = vi.fn();

    const api: Partial<PortfoliosViewApi> = {
      listPortfolios: vi.fn(async () => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          workspaceId: "wks_01" as WorkspaceId,
          portfolios: [...portfoliosList],
        },
      })),
      getPortfolioRollup: vi.fn(async (_ws, id) => {
        const pf = portfoliosList.find((item) => item.id === id) ?? pf1;
        return {
          ok: true as const,
          data: makeRollup(pf),
        };
      }),
      createPortfolio: vi.fn(async (_ws, body) => {
        const created = makePortfolio({
          id: "ptf_02" as PortfolioId,
          name: body.name,
          description: body.description ?? "",
          color: body.color ?? "blue",
          projectIds: (body.projectIds ?? []) as ProjectId[],
          projectCount: (body.projectIds ?? []).length,
        });
        portfoliosList.push(created);
        return {
          ok: true as const,
          data: {
            contractVersion: CONTRACT_VERSION,
            portfolio: created,
          },
        };
      }),
      getWorkspaceWorkload: vi.fn(async () => ({
        ok: true as const,
        data: makeWorkload(),
      })),
      upsertUserCapacity: vi.fn(async (_ws, targetUserId, body) => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          capacity: {
            workspaceId: "wks_01" as WorkspaceId,
            userId: targetUserId,
            displayName: "Regular Member",
            email: "member@example.com",
            role: "member" as const,
            weeklyCapacityTasks: body.weeklyCapacityTasks,
            weeklyCapacityHours: body.weeklyCapacityHours,
            defaultTaskHours: body.defaultTaskHours ?? 4,
            version: (body.expectedVersion ?? 0) + 1,
            isCustom: true,
            updatedAt: "2026-12-08T01:00:00.000Z",
          },
        },
      })),
    };

    const ctrl = renderPortfoliosView({
      i18n: makeI18n(),
      workspaceId: "wks_01" as WorkspaceId,
      workspaceRole: "admin",
      userId: "usr_admin" as UserId,
      projects,
      onSelectProject,
      api,
    });
    document.body.appendChild(ctrl.element);

    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector('[data-testid="portfolio-rollup-table"]'),
      ).not.toBeNull();
    });

    expect(ctrl.element.textContent).toContain("Core Initiatives");
    expect(ctrl.element.textContent).toContain("Platform Core");

    // Click project link -> drill-down callback
    const projLink = ctrl.element.querySelector<HTMLButtonElement>(
      '[data-project-id="prj_02"] .prood-portfolios-project-link',
    )!;
    projLink.click();
    expect(onSelectProject).toHaveBeenCalledWith("prj_02");

    // Create a second portfolio through the form
    ctrl.element
      .querySelector<HTMLButtonElement>('[data-testid="portfolio-new-btn"]')!
      .click();
    const nameInput = ctrl.element.querySelector<HTMLInputElement>(
      "#prood-portfolio-name-input",
    )!;
    nameInput.value = "Q1 Delivery";
    nameInput.dispatchEvent(new Event("input"));
    ctrl.element
      .querySelector<HTMLFormElement>('[data-testid="portfolio-create-form"]')!
      .dispatchEvent(new Event("submit"));

    await vi.waitFor(() => {
      expect(api.createPortfolio).toHaveBeenCalledWith(
        "wks_01",
        expect.objectContaining({ name: "Q1 Delivery" }),
      );
    });

    // Switch to Workload tab and verify overload + admin capacity editing
    ctrl.element
      .querySelector<HTMLButtonElement>('[data-testid="portfolios-tab-workload"]')!
      .click();
    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector('[data-testid="workload-members-table"]'),
      ).not.toBeNull();
    });

    expect(ctrl.element.textContent).toContain("Overloaded");
    const memberRow = ctrl.element.querySelector(
      '[data-capacity-user="usr_member"]',
    )!;
    const memberInputs = memberRow.querySelectorAll("input");
    expect(memberInputs).toHaveLength(3);
    memberInputs[0]!.value = "6";
    memberRow.querySelector("button")!.click();

    await vi.waitFor(() => {
      expect(api.upsertUserCapacity).toHaveBeenCalledWith(
        "wks_01",
        "usr_member",
        expect.objectContaining({
          expectedVersion: 0,
          weeklyCapacityTasks: 6,
        }),
      );
    });

    ctrl.destroy();
  });

  it("enforces viewer read-only and member self-only capacity editing in the UI", async () => {
    setupHappyDom();
    const pf1 = makePortfolio();
    const projects = [makeProject("prj_01", "Platform Core")];

    const baseApi: Partial<PortfoliosViewApi> = {
      listPortfolios: vi.fn(async () => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          workspaceId: "wks_01" as WorkspaceId,
          portfolios: [pf1],
        },
      })),
      getPortfolioRollup: vi.fn(async () => ({
        ok: true as const,
        data: makeRollup(pf1),
      })),
      getWorkspaceWorkload: vi.fn(async () => ({
        ok: true as const,
        data: makeWorkload(),
      })),
    };

    const ctrl = renderPortfoliosView({
      i18n: makeI18n(),
      workspaceId: "wks_01" as WorkspaceId,
      workspaceRole: "viewer",
      userId: "usr_viewer" as UserId,
      projects,
      api: baseApi,
    });
    document.body.appendChild(ctrl.element);

    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector('[data-testid="portfolio-rollup-table"]'),
      ).not.toBeNull();
    });

    expect(
      ctrl.element.querySelector('[data-testid="portfolio-new-btn"]'),
    ).toBeNull();
    expect(ctrl.element.textContent).not.toContain("Edit projects");
    expect(ctrl.element.textContent).not.toContain("Delete portfolio");

    ctrl.element
      .querySelector<HTMLButtonElement>('[data-testid="portfolios-tab-workload"]')!
      .click();
    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector('[data-testid="workload-members-table"]'),
      ).not.toBeNull();
    });
    expect(ctrl.element.querySelector("[data-capacity-user]")).toBeNull();

    // Drop the viewer snapshot before rendering the member's own permissions.
    ctrl.setContext({
      workspaceId: "wks_01" as WorkspaceId,
      workspaceRole: "member",
      userId: "usr_member" as UserId,
      projects,
    });
    expect(ctrl.element.querySelector('[data-testid="workload-members-table"]')).toBeNull();
    await vi.waitFor(() => {
      expect(ctrl.element.querySelector('[data-testid="workload-members-table"]')).not.toBeNull();
    });
    expect(
      ctrl.element.querySelector('[data-capacity-user="usr_admin"]'),
    ).toBeNull();
    expect(
      ctrl.element.querySelector('[data-capacity-user="usr_member"]'),
    ).not.toBeNull();

    ctrl.destroy();
  });

  it("ignores stale async responses after workspace switch or destroy (UI-01)", async () => {
    setupHappyDom();

    let resolveWs1!: (
      res: Awaited<ReturnType<PortfoliosViewApi["listPortfolios"]>>,
    ) => void;
    let resolveWs2!: (
      res: Awaited<ReturnType<PortfoliosViewApi["listPortfolios"]>>,
    ) => void;

    const api: Partial<PortfoliosViewApi> = {
      listPortfolios: vi.fn<PortfoliosViewApi["listPortfolios"]>((wsId) => {
        if (wsId === ("wks_01" as WorkspaceId)) {
          return new Promise<
            Awaited<ReturnType<PortfoliosViewApi["listPortfolios"]>>
          >((r) => {
            resolveWs1 = r;
          });
        }
        return new Promise<
          Awaited<ReturnType<PortfoliosViewApi["listPortfolios"]>>
        >((r) => {
          resolveWs2 = r;
        });
      }),
      getPortfolioRollup: vi.fn(async (_ws, id) => ({
        ok: true as const,
        data: makeRollup(
          makePortfolio({
            id,
            workspaceId: "wks_02" as WorkspaceId,
            name: "WS2 Portfolio",
          }),
        ),
      })),
    };

    const ctrl = renderPortfoliosView({
      i18n: makeI18n(),
      workspaceId: "wks_01" as WorkspaceId,
      workspaceRole: "admin",
      userId: "usr_admin" as UserId,
      projects: [],
      api,
    });

    // Switch immediately to wks_02 while wks_01 is still in flight
    ctrl.setContext({
      workspaceId: "wks_02" as WorkspaceId,
      workspaceRole: "admin",
      userId: "usr_admin" as UserId,
      projects: [],
    });

    resolveWs2({
      ok: true,
      data: {
        contractVersion: CONTRACT_VERSION,
        workspaceId: "wks_02" as WorkspaceId,
        portfolios: [
          makePortfolio({
            id: "ptf_ws2" as PortfolioId,
            workspaceId: "wks_02" as WorkspaceId,
            name: "WS2 Portfolio",
          }),
        ],
      },
    });

    await vi.waitFor(() => {
      expect(ctrl.element.textContent).toContain("WS2 Portfolio");
    });

    // Late resolution from wks_01 must not overwrite wks_02 DOM
    resolveWs1({
      ok: true,
      data: {
        contractVersion: CONTRACT_VERSION,
        workspaceId: "wks_01" as WorkspaceId,
        portfolios: [
          makePortfolio({
            id: "ptf_ws1" as PortfolioId,
            workspaceId: "wks_01" as WorkspaceId,
            name: "STALE WS1 PORTFOLIO",
          }),
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.element.textContent).not.toContain("STALE WS1 PORTFOLIO");
    expect(ctrl.element.textContent).toContain("WS2 Portfolio");

    // Teardown ignores subsequent async completions cleanly even if globals are gone
    ctrl.destroy();
    expect(ctrl.element.childNodes.length).toBe(0);
  });

  it("clears create busy state across overlapping mutations and keeps missing portfolio scope explicit until the user chooses another", async () => {
    setupHappyDom();
    const pf1 = makePortfolio({ id: "ptf_01" as PortfolioId, name: "Active Stream" });
    let portfoliosState = [pf1];
    let resolveCreate!: (
      res: Awaited<ReturnType<PortfoliosViewApi["createPortfolio"]>>,
    ) => void;
    let resolveDelete!: (
      res: Awaited<ReturnType<PortfoliosViewApi["deletePortfolio"]>>,
    ) => void;

    const api: Partial<PortfoliosViewApi> = {
      listPortfolios: vi.fn(async () => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          workspaceId: "wks_01" as WorkspaceId,
          portfolios: [...portfoliosState],
        },
      })),
      getPortfolioRollup: vi.fn(async () => ({
        ok: true as const,
        data: makeRollup(pf1),
      })),
      createPortfolio: vi.fn(
        () =>
          new Promise<Awaited<ReturnType<PortfoliosViewApi["createPortfolio"]>>>(
            (r) => {
              resolveCreate = r;
            },
          ),
      ),
      deletePortfolio: vi.fn(
        () =>
          new Promise<Awaited<ReturnType<PortfoliosViewApi["deletePortfolio"]>>>(
            (r) => {
              resolveDelete = r;
            },
          ),
      ),
      getWorkspaceWorkload: vi.fn(async (_ws, params) => ({
        ok: true as const,
        data: {
          ...makeWorkload(),
          portfolioId: params?.portfolioId ?? null,
        },
      })),
    };

    const ctrl = renderPortfoliosView({
      i18n: makeI18n(),
      workspaceId: "wks_01" as WorkspaceId,
      workspaceRole: "admin",
      userId: "usr_admin" as UserId,
      projects: [],
      api,
    });
    document.body.appendChild(ctrl.element);

    await vi.waitFor(() => {
      expect(ctrl.element.textContent).toContain("Active Stream");
    });

    // Open create form & submit while also triggering delete before create settles
    ctrl.element
      .querySelector<HTMLButtonElement>('[data-testid="portfolio-new-btn"]')!
      .click();
    const nameInput = ctrl.element.querySelector<HTMLInputElement>(
      "#prood-portfolio-name-input",
    )!;
    nameInput.value = "Failed Create";
    nameInput.dispatchEvent(new Event("input"));
    ctrl.element
      .querySelector<HTMLFormElement>('[data-testid="portfolio-create-form"]')!
      .dispatchEvent(new Event("submit"));

    // Overlap with delete
    const confirmDelete = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    window.confirm = confirmDelete;
    ctrl.element
      .querySelector<HTMLButtonElement>(".prood-portfolios-detail-actions .prood-btn-danger")!
      .click();

    expect(api.deletePortfolio).not.toHaveBeenCalled();
    ctrl.element.querySelector<HTMLButtonElement>(".prood-portfolios-detail-actions .prood-btn-danger")!.click();
    expect(api.deletePortfolio).toHaveBeenCalledOnce();
    Reflect.deleteProperty(window,"confirm");
    resolveDelete({
      ok: false,
      status: 409,
      code: "VERSION_CONFLICT",
      messageKey: "error.versionConflict",
    });
    resolveCreate({
      ok: false,
      status: 409,
      code: "CONFLICT",
      messageKey: "error.conflict",
    });

    await vi.waitFor(() => {
      const submitBtn = ctrl.element.querySelector<HTMLButtonElement>(
        '[data-testid="portfolio-create-form"] button[type="submit"]',
      );
      expect(submitBtn?.disabled).toBe(false);
    });

    // Switch to Workload tab, filter to ptf_01, then simulate remote deletion via refresh
    ctrl.element
      .querySelector<HTMLButtonElement>('[data-testid="portfolios-tab-workload"]')!
      .click();
    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector("#prood-workload-scope-select"),
      ).not.toBeNull();
    });
    const scopeSel = ctrl.element.querySelector<HTMLSelectElement>(
      "#prood-workload-scope-select",
    )!;
    scopeSel.value = "ptf_01";
    scopeSel.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(api.getWorkspaceWorkload).toHaveBeenCalledWith(
        "wks_01",
        expect.objectContaining({ portfolioId: "ptf_01" }),
      );
    });

    // A revoked scope must not silently broaden to all projects.
    portfoliosState = [];
    window.dispatchEvent(new Event("prood:portfolios-refresh"));

    await vi.waitFor(() => {
      expect(ctrl.element.querySelector("#prood-workload-scope-select option:disabled")).not.toBeNull();
      expect(ctrl.element.querySelector('[data-testid="workload-members-table"]')).toBeNull();
    });
    expect(api.getWorkspaceWorkload).toHaveBeenLastCalledWith("wks_01", expect.objectContaining({ portfolioId: "ptf_01" }));
    const nextScope = ctrl.element.querySelector<HTMLSelectElement>("#prood-workload-scope-select")!;
    nextScope.value = "";
    nextScope.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      expect(api.getWorkspaceWorkload).toHaveBeenLastCalledWith("wks_01", {
        period: "this_week",
        includeSubtasks: true,
      });
    });

    ctrl.destroy();
  });

  it("preserves captured portfolio version while editing projects and keeps unsaved capacity drafts across realtime refreshes", async () => {
    setupHappyDom();
    let currentPortfolio = makePortfolio({
      id: "ptf_01" as PortfolioId,
      version: 1,
      projectIds: ["prj_01" as ProjectId],
    });
    const workloadData = makeWorkload();
    const api: Partial<PortfoliosViewApi> = {
      listPortfolios: vi.fn(async () => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          workspaceId: "wks_01" as WorkspaceId,
          portfolios: [currentPortfolio],
        },
      })),
      getPortfolioRollup: vi.fn(async () => ({
        ok: true as const,
        data: makeRollup(currentPortfolio),
      })),
      setPortfolioProjects: vi.fn(async (_ws, _id, body) => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          portfolio: makePortfolio({
            id: "ptf_01" as PortfolioId,
            version: body.expectedVersion + 1,
            projectIds: body.projectIds,
          }),
        },
      })),
      getWorkspaceWorkload: vi.fn(async () => ({
        ok: true as const,
        data: workloadData,
      })),
      upsertUserCapacity: vi.fn(async (_ws, targetUserId, body) => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          capacity: {
            workspaceId: "wks_01" as WorkspaceId,
            userId: targetUserId,
            displayName: "Regular Member",
            email: "member@example.com",
            role: "member" as const,
            weeklyCapacityTasks: body.weeklyCapacityTasks,
            weeklyCapacityHours: body.weeklyCapacityHours,
            defaultTaskHours: body.defaultTaskHours ?? 4,
            version: (body.expectedVersion ?? 0) + 1,
            isCustom: true,
            updatedAt: "2026-12-08T01:00:00.000Z",
          },
        },
      })),
    };

    const ctrl = renderPortfoliosView({
      i18n: makeI18n(),
      workspaceId: "wks_01" as WorkspaceId,
      workspaceRole: "admin",
      userId: "usr_admin" as UserId,
      projects: [
        makeProject("prj_01", "Platform Core"),
        makeProject("prj_02", "Web Shell"),
      ],
      api,
    });
    document.body.appendChild(ctrl.element);

    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector(".prood-portfolios-detail-actions"),
      ).not.toBeNull();
    });

    // Begin editing projects at version 1
    ctrl.element
      .querySelector<HTMLButtonElement>(".prood-portfolios-detail-actions button")!
      .click();
    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector('[data-testid="portfolio-edit-projects-panel"]'),
      ).not.toBeNull();
    });

    // Remote SSE advances portfolio version to 2 while project editor stays open
    currentPortfolio = makePortfolio({
      id: "ptf_01" as PortfolioId,
      version: 2,
      projectIds: ["prj_01" as ProjectId, "prj_02" as ProjectId],
    });
    window.dispatchEvent(new Event("prood:portfolios-refresh"));
    await vi.waitFor(() => {
      expect(api.listPortfolios).toHaveBeenCalledTimes(2);
    });

    // Saving must still send captured version 1 (not silently overwrite with 2)
    ctrl.element
      .querySelector<HTMLButtonElement>(
        '[data-testid="portfolio-edit-projects-panel"] .prood-btn-primary',
      )!
      .click();
    await vi.waitFor(() => {
      expect(api.setPortfolioProjects).toHaveBeenCalledWith(
        "wks_01",
        "ptf_01",
        expect.objectContaining({ expectedVersion: 1 }),
      );
    });

    // Switch to Workload, type an unsaved capacity draft, trigger realtime refresh -> draft survives!
    ctrl.element
      .querySelector<HTMLButtonElement>('[data-testid="portfolios-tab-workload"]')!
      .click();
    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector('[data-capacity-user="usr_member"]'),
      ).not.toBeNull();
    });

    const tasksInput = ctrl.element.querySelector<HTMLInputElement>(
      '[data-capacity-user="usr_member"] input',
    )!;
    tasksInput.value = "99";
    tasksInput.dispatchEvent(new Event("input"));

    window.dispatchEvent(new Event("prood:portfolios-refresh"));
    await vi.waitFor(() => {
      expect(api.getWorkspaceWorkload).toHaveBeenCalledTimes(2);
    });

    const refreshedTasksInput = ctrl.element.querySelector<HTMLInputElement>(
      '[data-capacity-user="usr_member"] input',
    )!;
    expect(refreshedTasksInput.value).toBe("99");

    // Cancel/reset clears draft and reloads latest server baseline cleanly
    const cancelBtn = ctrl.element.querySelector<HTMLButtonElement>(
      '[data-capacity-cancel="usr_member"]',
    )!;
    expect(cancelBtn).not.toBeNull();
    cancelBtn.click();

    await vi.waitFor(() => {
      const resetInput = ctrl.element.querySelector<HTMLInputElement>(
        '[data-capacity-user="usr_member"] input',
      )!;
      expect(resetInput.value).toBe("10");
    });

    ctrl.destroy();
  });

  it("includes linked archived projects from rollup in the project editor so they can be removed", async () => {
    setupHappyDom();
    const activeProject = makeProject("prj_01", "Active Stream");
    const pf = makePortfolio({
      id: "ptf_01" as PortfolioId,
      projectIds: ["prj_01" as ProjectId, "prj_arch" as ProjectId],
    });
    const rollupWithArchived: PortfolioRollupResponse = {
      ...makeRollup(pf),
      projects: [
        {
          ...makeRollup(pf).projects[0]!,
          projectId: "prj_01" as ProjectId,
          name: "Active Stream",
          archivedAt: null,
        },
        {
          ...makeRollup(pf).projects[1]!,
          projectId: "prj_arch" as ProjectId,
          name: "Archived Legacy",
          archivedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    };
    const api: Partial<PortfoliosViewApi> = {
      listPortfolios: vi.fn(async () => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          workspaceId: "wks_01" as WorkspaceId,
          portfolios: [pf],
        },
      })),
      getPortfolioRollup: vi.fn(async () => ({
        ok: true as const,
        data: rollupWithArchived,
      })),
      setPortfolioProjects: vi.fn(async (_ws, _id, body) => ({
        ok: true as const,
        data: {
          contractVersion: CONTRACT_VERSION,
          portfolio: { ...pf, projectIds: body.projectIds, version: pf.version + 1 },
        },
      })),
    };

    // Shell active projects list omits prj_arch, yet Edit projects exposes it via rollup
    const ctrl = renderPortfoliosView({
      i18n: makeI18n(),
      workspaceId: "wks_01" as WorkspaceId,
      workspaceRole: "admin",
      userId: "usr_admin" as UserId,
      projects: [activeProject],
      api,
    });
    document.body.appendChild(ctrl.element);

    await vi.waitFor(() => {
      expect(
        ctrl.element.querySelector('[data-testid="portfolio-rollup-table"]'),
      ).not.toBeNull();
    });

    // Active row has clickable drill-down button; archived row does not
    expect(
      ctrl.element.querySelector(
        '[data-project-id="prj_01"] .prood-portfolios-project-link',
      ),
    ).not.toBeNull();
    expect(
      ctrl.element.querySelector(
        '[data-project-id="prj_arch"] .prood-portfolios-project-link',
      ),
    ).toBeNull();
    expect(
      ctrl.element.querySelector('[data-project-id="prj_arch"]')?.textContent,
    ).toContain("Archived Legacy");

    ctrl.element
      .querySelector<HTMLButtonElement>(".prood-portfolios-detail-actions button")!
      .click();

    const archItem = ctrl.element.querySelector<HTMLLabelElement>(
      '[data-testid="portfolio-edit-projects-panel"] label:nth-child(2)',
    )!;
    expect(archItem.textContent).toContain("Archived Legacy");
    const archCheckbox = archItem.querySelector<HTMLInputElement>("input")!;
    expect(archCheckbox.checked).toBe(true);
    archCheckbox.checked = false;
    archCheckbox.dispatchEvent(new Event("change"));

    ctrl.element
      .querySelector<HTMLButtonElement>(
        '[data-testid="portfolio-edit-projects-panel"] .prood-btn-primary',
      )!
      .click();

    await vi.waitFor(() => {
      expect(api.setPortfolioProjects).toHaveBeenCalledWith(
        "wks_01",
        "ptf_01",
        expect.objectContaining({ projectIds: ["prj_01"] }),
      );
    });

    ctrl.destroy();
  });
});
