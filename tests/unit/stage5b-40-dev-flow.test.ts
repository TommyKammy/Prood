// @vitest-environment happy-dom
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  buildGithubSecretHint,
  computeCycleProgress,
  computeSha256Hex,
  extractIssueKeyCandidates,
  isSafeHttpsUrl,
  isTaskTriageState,
  isTriageDecision,
  normalizeGithubRepository,
  scoreSimilarTask,
  validateCycleDateRange,
  validateCycleName,
  verifyGithubWebhookSignature,
  type ProjectId,
  type StatusId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { CONTRACT_VERSION, type ProjectDto } from "@prood/contracts";
import { renderDevFlowView } from "../../apps/web/src/dev-flow-view.js";
import { createI18n } from "../../apps/web/src/i18n/messages.js";

const wsId = "wks_01jfdw00000000000000000001" as WorkspaceId;
const prjId = "prj_01jfdw00000000000000000001" as ProjectId;
const usrAdmin = "usr_01jfdw00000000000000000001" as UserId;
const usrViewer = "usr_01jfdw00000000000000000002" as UserId;
const stsTodo = "sts_01jfdw00000000000000000001" as StatusId;
const stsDone = "sts_01jfdw00000000000000000002" as StatusId;

function makeProject(
  overrides: Partial<ProjectDto> = {},
): ProjectDto {
  return {
    id: prjId,
    workspaceId: wsId,
    kind: "development",
    visibility: "workspace",
    name: "Core Platform",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    statuses: [
      { id: stsTodo, projectId: prjId, name: "Todo", category: "todo", position: 0 },
      { id: stsDone, projectId: prjId, name: "Done", category: "done", position: 1 },
    ],
    devSettings: null,
    myRole: "admin",
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

describe("Stage 5B PR 40 Dev Flow unit tests", () => {
  it("validates triage, cycle ranges/progress, GitHub repo normalization, URLs, and issue keys", () => {
    expect(isTaskTriageState("pending")).toBe(true);
    expect(isTaskTriageState("merged")).toBe(true);
    expect(isTaskTriageState("unknown")).toBe(false);
    expect(isTriageDecision("snooze")).toBe(true);
    expect(isTriageDecision("reject")).toBe(false);

    expect(validateCycleName("  Sprint 12  ")).toEqual({
      ok: true,
      value: "Sprint 12",
    });
    expect(validateCycleName("")).toEqual({ ok: false });
    expect(validateCycleDateRange("2026-12-01", "2026-12-14")).toEqual({
      ok: true,
      startsOn: "2026-12-01",
      endsOn: "2026-12-14",
    });
    expect(validateCycleDateRange("2026-12-14", "2026-12-01")).toEqual({
      ok: false,
    });
    expect(computeCycleProgress(8, 3)).toEqual({
      totalTasks: 8,
      completedTasks: 3,
      incompleteTasks: 5,
      completionPercent: 38,
    });

    expect(normalizeGithubRepository(" OctoCat/Prood-Repo ")).toBe(
      "octocat/prood-repo",
    );
    expect(normalizeGithubRepository("../bad")).toBeNull();
    expect(isSafeHttpsUrl("https://github.com/octocat/prood/pull/42")).toBe(
      true,
    );
    expect(isSafeHttpsUrl("http://github.com/octocat/prood/pull/42")).toBe(
      false,
    );
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBe(false);

    expect(buildGithubSecretHint("whsec_abcdef1234")).toBe("...1234");

    const keys = extractIssueKeyCandidates([
      "fix(auth): resolve prd-42 and COR-9",
      "Related: PRD-42 and OPS-101",
    ]);
    expect(keys.map((k) => k.raw)).toEqual(["PRD-42", "COR-9", "OPS-101"]);

    // Underscore boundary in branch names and allowedPrefixes filtering past noisy body tokens
    const noisyPrefixList = Array.from({ length: 25 }, (_, i) => `CVE-${i + 1}`).join(" ");
    const scopedKeys = extractIssueKeyCandidates(
      [
        "feat/fix_ENG-42_auth",
        `${noisyPrefixList} UTF-8 ISO-8601 ENG-99`,
      ],
      { allowedPrefixes: new Set(["ENG"]) },
    );
    expect(scopedKeys.map((k) => k.raw)).toEqual(["ENG-42", "ENG-99"]);
  });

  it("scores bilingual English and Japanese similar tasks accurately", () => {
    const enHigh = scoreSimilarTask(
      {
        title: "OAuth token refresh race condition on Safari",
        description: "Session drops when multiple tabs refresh concurrently.",
      },
      {
        title: "Safari OAuth token refresh fails with race condition",
        description: "Concurrent refresh requests invalidate session cookie.",
      },
    );
    const enLow = scoreSimilarTask(
      {
        title: "OAuth token refresh race condition on Safari",
        description: "Session drops",
      },
      {
        title: "Update CSV billing footer alignment",
        description: "Spacing tweak in export dialog",
      },
    );
    expect(enHigh.score).toBeGreaterThan(0.5);
    expect(enLow.score).toBeLessThan(0.15);

    const jaHigh = scoreSimilarTask(
      {
        title: "タイムライン表示の開始日ソート不具合",
        description: "日本語ロケール時に日付並びが崩れる",
      },
      {
        title: "タイムライン表示で開始日ソート順が不正になる問題",
        description: "日本語環境で再現する不具合",
      },
    );
    expect(jaHigh.score).toBeGreaterThan(0.45);
  });

  it("verifies GitHub HMAC-SHA256 signatures cleanly and rejects tampering", async () => {
    const secret = "whsec_unit_test_secret_123456";
    const bodyText = JSON.stringify({ action: "opened", number: 7 });
    const bytes = new TextEncoder().encode(bodyText);
    const hex = createHmac("sha256", secret).update(bytes).digest("hex");

    expect(
      await verifyGithubWebhookSignature(secret, bytes, `sha256=${hex}`),
    ).toBe(true);
    expect(
      await verifyGithubWebhookSignature(
        secret,
        new TextEncoder().encode(`${bodyText} `),
        `sha256=${hex}`,
      ),
    ).toBe(false);
    expect(
      await verifyGithubWebhookSignature("wrong_secret_12345678", bytes, `sha256=${hex}`),
    ).toBe(false);
    expect(
      await verifyGithubWebhookSignature(secret, bytes, hex),
    ).toBe(false);

    const sha = await computeSha256Hex(bytes);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });

  it("enforces UI-01 draft preservation across SSE refreshes and viewer/admin permissions in DevFlowView", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchCalls += 1;
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/triage")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            projectId: prjId,
            tasks: [],
            counts: { pending: 0, snoozed: 0, totalQueue: 0 },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/cycles")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            projectId: prjId,
            cycles: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/deliveries")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            projectId: prjId,
            deliveries: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/github-webhook")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            webhook: null,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", messageKey: "error.notFound" } }), { status: 404 });
    }) as typeof fetch;

    try {
      const i18n = createI18n();
      const ctrl = renderDevFlowView({
        i18n,
        workspaceId: wsId,
        project: makeProject({ myRole: "admin" }),
        userId: usrAdmin,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchCalls).toBeGreaterThanOrEqual(4);

      const titleInput = ctrl.element.querySelector<HTMLInputElement>(
        "[data-triage-create-title]",
      )!;
      expect(titleInput).not.toBeNull();
      titleInput.value = "Draft unsaved bug report";
      titleInput.dispatchEvent(new Event("input"));

      window.dispatchEvent(new Event("prood:dev-flow-refresh"));
      await new Promise((r) => setTimeout(r, 20));

      const afterRefresh = ctrl.element.querySelector<HTMLInputElement>(
        "[data-triage-create-title]",
      )!;
      expect(afterRefresh.value).toBe("Draft unsaved bug report");

      ctrl.setContext({
        workspaceId: wsId,
        project: makeProject({ myRole: "viewer" }),
        userId: usrViewer,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(ctrl.element.querySelector("[data-triage-create-form]")).toBeNull();

      ctrl.element
        .querySelector<HTMLButtonElement>('[data-dev-flow-tab="webhook"]')!
        .click();
      const saveBtn = ctrl.element.querySelector<HTMLButtonElement>(
        "[data-gh-webhook-save]",
      )!;
      expect(saveBtn.disabled).toBe(true);

      ctrl.destroy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("tracks concurrent Find Similar requests per task card independently without leaving loading state stuck", async () => {
    const tsk1 = "tsk_01jfdw00000000000000000001" as never;
    const tsk2 = "tsk_01jfdw00000000000000000002" as never;
    let resolveSim1!: (r: Response) => void;
    let resolveSim2!: (r: Response) => void;
    const sim1Promise = new Promise<Response>((r) => {
      resolveSim1 = r;
    });
    const sim2Promise = new Promise<Response>((r) => {
      resolveSim2 = r;
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/triage")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            projectId: prjId,
            tasks: [
              {
                id: tsk1,
                workspaceId: wsId,
                projectId: prjId,
                effectiveProjectId: prjId,
                parentTaskId: null,
                issueKey: "DEV-1",
                statusId: stsTodo,
                sectionId: null,
                title: "First card",
                description: "",
                assigneeId: null,
                assigneeName: null,
                createdBy: usrAdmin,
                startOn: null,
                dueOn: null,
                completedAt: null,
                position: 0,
                sortOrder: "a0",
                taskKind: "task",
                progress: 0,
                cycleId: null,
                triageState: "pending",
                triageSnoozedUntil: null,
                triageMergedIntoTaskId: null,
                customFields: [],
                version: 1,
                subjectContentVersion: 1,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
              {
                id: tsk2,
                workspaceId: wsId,
                projectId: prjId,
                effectiveProjectId: prjId,
                parentTaskId: null,
                issueKey: "DEV-2",
                statusId: stsTodo,
                sectionId: null,
                title: "Second card",
                description: "",
                assigneeId: null,
                assigneeName: null,
                createdBy: usrAdmin,
                startOn: null,
                dueOn: null,
                completedAt: null,
                position: 1,
                sortOrder: "a1",
                taskKind: "task",
                progress: 0,
                cycleId: null,
                triageState: "pending",
                triageSnoozedUntil: null,
                triageMergedIntoTaskId: null,
                customFields: [],
                version: 1,
                subjectContentVersion: 1,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ],
            counts: { pending: 2, snoozed: 0, totalQueue: 2 },
          }),
          { status: 200 },
        );
      }
      if (url.includes(`/tasks/${tsk1}/similar`)) return sim1Promise;
      if (url.includes(`/tasks/${tsk2}/similar`)) return sim2Promise;
      if (url.includes("/cycles")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, projectId: prjId, cycles: [] }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ contractVersion: CONTRACT_VERSION, webhook: null, deliveries: [] }),
        { status: 200 },
      );
    }) as typeof fetch;

    try {
      const i18n = createI18n();
      const ctrl = renderDevFlowView({
        i18n,
        workspaceId: wsId,
        project: makeProject({ myRole: "admin" }),
        userId: usrAdmin,
      });
      await new Promise((r) => setTimeout(r, 20));

      const cards = ctrl.element.querySelectorAll<HTMLElement>("[data-triage-item]");
      expect(cards).toHaveLength(2);
      cards[0]!.querySelector<HTMLButtonElement>("[data-triage-find-similar]")!.click();
      cards[1]!.querySelector<HTMLButtonElement>("[data-triage-find-similar]")!.click();

      resolveSim2(
        new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, taskId: tsk2, items: [] }),
          { status: 200 },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
      resolveSim1(
        new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, taskId: tsk1, items: [] }),
          { status: 200 },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));

      const afterCards = ctrl.element.querySelectorAll<HTMLElement>("[data-triage-item]");
      expect(
        afterCards[0]!.querySelector<HTMLButtonElement>("[data-triage-find-similar]")!.disabled,
      ).toBe(false);
      expect(
        afterCards[1]!.querySelector<HTMLButtonElement>("[data-triage-find-similar]")!.disabled,
      ).toBe(false);
      ctrl.destroy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("hydrates fetched webhook settings even if the user opens the Webhook tab before loadAll resolves", async () => {
    let resolveWebhook!: (r: Response) => void;
    const webhookPromise = new Promise<Response>((r) => {
      resolveWebhook = r;
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/github-webhook")) return webhookPromise;
      if (url.includes("/github-webhook/deliveries")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, projectId: prjId, deliveries: [] }),
          { status: 200 },
        );
      }
      if (url.includes("/triage")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            projectId: prjId,
            tasks: [],
            counts: { pending: 0, snoozed: 0, totalQueue: 0 },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/cycles")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, projectId: prjId, cycles: [] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    try {
      const i18n = createI18n();
      const ctrl = renderDevFlowView({
        i18n,
        workspaceId: wsId,
        project: makeProject({ id: "prj_01jfdw00000000000000000099" as ProjectId, myRole: "admin" }),
        userId: usrAdmin,
      });
      // Open Webhook tab BEFORE initial loadAll() settles
      ctrl.element
        .querySelector<HTMLButtonElement>('[data-dev-flow-tab="webhook"]')!
        .click();
      expect(
        ctrl.element.querySelector<HTMLInputElement>("[data-gh-repo-input]")!.value,
      ).toBe("");

      resolveWebhook(
        new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            webhook: {
              id: "ghw_01jfdw00000000000000000001",
              workspaceId: wsId,
              projectId: "prj_01jfdw00000000000000000099",
              repositoryFullName: "acme/hydrated-repo",
              secretHint: "whsec_...1234",
              webhookPath: "/api/webhooks/github/ghw_01jfdw00000000000000000001",
              enabled: true,
              prOpenedStatusId: stsTodo,
              prMergedStatusId: stsDone,
              issueClosedStatusId: null,
              triageNewIssues: true,
              version: 1,
              createdBy: usrAdmin,
              updatedBy: usrAdmin,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          }),
          { status: 200 },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(
        ctrl.element.querySelector<HTMLInputElement>("[data-gh-repo-input]")!.value,
      ).toBe("acme/hydrated-repo");
      expect(
        ctrl.element.querySelector<HTMLInputElement>("[data-gh-triage-issues-checkbox]")!.checked,
      ).toBe(true);
      ctrl.destroy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("caches refreshed expanded cycle tasks under the requested cycle ID when switching expanded cycles concurrently", async () => {
    const cycA = "cyc_01jfdw00000000000000000001";
    const cycB = "cyc_01jfdw00000000000000000002";
    let refreshCycleACount = 0;
    let resolveDelayedA!: (r: Response) => void;
    const delayedAPromise = new Promise<Response>((r) => {
      resolveDelayedA = r;
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/triage")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            projectId: prjId,
            tasks: [],
            counts: { pending: 0, snoozed: 0, totalQueue: 0 },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/cycles")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            projectId: prjId,
            cycles: [
              {
                id: cycA,
                workspaceId: wsId,
                projectId: prjId,
                number: 1,
                name: "Cycle A",
                description: "",
                startsOn: "2026-12-01",
                endsOn: "2026-12-14",
                status: "active",
                completedAt: null,
                version: 1,
                totalTasks: 1,
                completedTasks: 0,
                incompleteTasks: 1,
                completionPercent: 0,
                createdBy: usrAdmin,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
              {
                id: cycB,
                workspaceId: wsId,
                projectId: prjId,
                number: 2,
                name: "Cycle B",
                description: "",
                startsOn: "2026-12-15",
                endsOn: "2026-12-28",
                status: "upcoming",
                completedAt: null,
                version: 1,
                totalTasks: 1,
                completedTasks: 0,
                incompleteTasks: 1,
                completionPercent: 0,
                createdBy: usrAdmin,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`cycle=${cycA}`)) {
        refreshCycleACount += 1;
        if (refreshCycleACount === 2) return delayedAPromise;
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            tasks: [{ id: "tsk_01jfdw00000000000000000011", issueKey: "DEV-11", title: "Task From Cycle A", completedAt: null }],
          }),
          { status: 200 },
        );
      }
      if (url.includes(`cycle=${cycB}`)) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            tasks: [{ id: "tsk_01jfdw00000000000000000012", issueKey: "DEV-12", title: "Task From Cycle B", completedAt: null }],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ contractVersion: CONTRACT_VERSION, webhook: null, deliveries: [] }),
        { status: 200 },
      );
    }) as typeof fetch;

    try {
      const i18n = createI18n();
      const ctrl = renderDevFlowView({
        i18n,
        workspaceId: wsId,
        project: makeProject({ myRole: "admin" }),
        userId: usrAdmin,
      });
      await new Promise((r) => setTimeout(r, 20));
      ctrl.element.querySelector<HTMLButtonElement>('[data-dev-flow-tab="cycles"]')!.click();
      ctrl.element.querySelector<HTMLButtonElement>(`[data-cycle-toggle-tasks="${cycA}"]`)!.click();
      await new Promise((r) => setTimeout(r, 20));

      // Trigger realtime refresh while Cycle A is expanded, then switch immediately to Cycle B
      window.dispatchEvent(new Event("prood:dev-flow-refresh"));
      await new Promise((r) => setTimeout(r, 10));
      ctrl.element.querySelector<HTMLButtonElement>(`[data-cycle-toggle-tasks="${cycB}"]`)!.click();
      await new Promise((r) => setTimeout(r, 20));

      resolveDelayedA(
        new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            tasks: [{ id: "tsk_01jfdw00000000000000000011", issueKey: "DEV-11", title: "Task From Cycle A", completedAt: null }],
          }),
          { status: 200 },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));

      const panelText = ctrl.element.querySelector("[data-cycle-tasks-panel]")!.textContent ?? "";
      expect(panelText).toContain("Task From Cycle B");
      expect(panelText).not.toContain("Task From Cycle A");
      ctrl.destroy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("scopes prood:dev-flow-refresh to active project, enforces mutation busy guard, and never leaks webhook secret into module drafts", async () => {
    const cycUrlPart = `/projects/${prjId}/cycles`;
    let triageGetCount = 0;
    let createCycleCalls = 0;
    let resolveCreateCycle!: (r: Response) => void;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/triage")) {
        triageGetCount += 1;
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            tasks: [],
            counts: { pending: 0, snoozed: 0, totalQueue: 0 },
          }),
          { status: 200 },
        );
      }
      if (url.includes(cycUrlPart) && init?.method === "POST") {
        createCycleCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveCreateCycle = resolve;
        });
      }
      if (url.includes(cycUrlPart)) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, cycles: [] }),
          { status: 200 },
        );
      }
      if (url.includes("/github-webhook/deliveries")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, deliveries: [] }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ contractVersion: CONTRACT_VERSION, webhook: null }),
        { status: 200 },
      );
    }) as typeof fetch;

    try {
      const i18n = createI18n();
      const ctrl = renderDevFlowView({
        i18n,
        workspaceId: wsId,
        project: makeProject({ myRole: "admin" }),
        userId: usrAdmin,
      });
      await new Promise((r) => setTimeout(r, 20));
      const baseTriageCount = triageGetCount;

      // Foreign project event must be ignored
      window.dispatchEvent(
        new CustomEvent("prood:dev-flow-refresh", {
          detail: { projectId: "prj_99999999999999999999999999" },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(triageGetCount).toBe(baseTriageCount);

      // Active project event triggers silent refresh without loading flash
      window.dispatchEvent(
        new CustomEvent("prood:dev-flow-refresh", { detail: { projectId: prjId } }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(triageGetCount).toBe(baseTriageCount + 1);

      // Mutation busy guard prevents duplicate POST on double-submit
      ctrl.element.querySelector<HTMLButtonElement>('[data-dev-flow-tab="cycles"]')!.click();
      const nameInput = ctrl.element.querySelector<HTMLInputElement>("[data-cycle-name-input]")!;
      nameInput.value = "Sprint Double";
      nameInput.dispatchEvent(new Event("input"));
      const cycleForm = ctrl.element.querySelector<HTMLFormElement>("[data-cycle-create-form]")!;
      cycleForm.dispatchEvent(new Event("submit", { cancelable: true }));
      cycleForm.dispatchEvent(new Event("submit", { cancelable: true }));
      expect(createCycleCalls).toBe(1);
      resolveCreateCycle(
        new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            cycle: {
              id: "cyc_01jfdw00000000000000000001",
              workspaceId: wsId,
              projectId: prjId,
              number: 1,
              name: "Sprint Double",
              description: "",
              startsOn: "2026-12-01",
              endsOn: "2026-12-14",
              status: "upcoming",
              completedAt: null,
              version: 1,
              totalTasks: 0,
              completedTasks: 0,
              incompleteTasks: 0,
              completionPercent: 0,
            },
          }),
          { status: 201 },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));

      // Secret typed in webhook tab must NOT persist across destroy() & reopen
      ctrl.element.querySelector<HTMLButtonElement>('[data-dev-flow-tab="webhook"]')!.click();
      const secretInput = ctrl.element.querySelector<HTMLInputElement>("[data-gh-secret-input]")!;
      secretInput.value = "whsec_top_secret_do_not_persist";
      secretInput.dispatchEvent(new Event("input"));
      ctrl.destroy();

      const reopened = renderDevFlowView({
        i18n,
        workspaceId: wsId,
        project: makeProject({ myRole: "admin" }),
        userId: usrAdmin,
      });
      await new Promise((r) => setTimeout(r, 20));
      reopened.element.querySelector<HTMLButtonElement>('[data-dev-flow-tab="webhook"]')!.click();
      expect(
        reopened.element.querySelector<HTMLInputElement>("[data-gh-secret-input]")!.value,
      ).toBe("");
      reopened.destroy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
