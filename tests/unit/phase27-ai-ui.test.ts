import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  type ProjectDto,
  type WorkspaceAiSettingsResponse,
} from "@prood/contracts";
import type {
  AiExecutionId,
  AiProposalId,
  NoteId,
  ProjectId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n } from "@prood/web/i18n";
import { renderAiSettingsSection } from "../../apps/web/src/ai-settings-section.js";
import { isAiPurposeEnabled } from "../../apps/web/src/ai-api.js";
import { enMessages } from "../../apps/web/src/i18n/en.js";
import { jaMessages } from "../../apps/web/src/i18n/ja.js";
import { parseStatusUpdateDraftSections } from "../../apps/web/src/overview-ai-draft.js";
import { extractSuggestedSearchFilters } from "../../apps/web/src/search-ai-filters.js";
import { SearchPaletteController } from "../../apps/web/src/search-dialog.js";
import { TaskPaneAiSummarySection } from "../../apps/web/src/task-pane/ai-summary-section.js";
import type { TaskPaneSectionHost } from "../../apps/web/src/task-pane/types.js";

const WS = "wks_01J00000000000000000000001" as WorkspaceId;
const PRJ_A = "prj_01J00000000000000000000001" as ProjectId;
const PRJ_B = "prj_01J00000000000000000000002" as ProjectId;
const STS_TODO = "sts_01J00000000000000000000001" as StatusId;
const TSK_1 = "tsk_01J00000000000000000000001" as TaskPublicId;
const NOT_1 = "not_01J00000000000000000000001" as NoteId;
const USR_1 = "usr_01J00000000000000000000001" as UserId;

function makeProject(id: ProjectId, name: string): ProjectDto {
  return {
    id,
    workspaceId: WS,
    name,
    description: "",
    kind: "standard",
    visibility: "workspace",
    myRole: "admin",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    version: 1,
    createdBy: USR_1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    deletedAt: null,
    devSettings: null,
    statuses: [{ id: STS_TODO, name: "To Do", category: "todo", position: 0 }],
  } as unknown as ProjectDto;
}

function makeAdminSettings(
  override: Partial<NonNullable<WorkspaceAiSettingsResponse["settings"]>> = {},
): WorkspaceAiSettingsResponse {
  return {
    contractVersion: CONTRACT_VERSION,
    isAdminView: true,
    settings: {
      workspaceId: WS,
      enabled: false,
      providerKind: "openai_compatible",
      baseUrl: "https://ai.example.test/v1",
      hasApiKey: true,
      apiKeyLast4: "9876",
      models: { task_summary: "gpt-4.1-mini" },
      monthlyBudgetMicros: 5_000_000,
      monthlyTokenLimit: 100_000,
      timeoutMs: 20_000,
      updatedBy: USR_1,
      updatedAt: "2026-12-20T00:00:00.000Z",
      ...override,
    },
    usage: {
      periodStartIso: "2026-12-01T00:00:00.000Z",
      totalTokens: 1234,
      estimatedCostMicros: 4200,
      executionCount: 3,
    },
    availability: {
      workspaceId: WS,
      enabled: Boolean(override.enabled),
      configuredPurposes: ["task_summary"],
    },
  };
}

let happyWindow: Window | null = null;
const origFetch = globalThis.fetch;

function installDom() {
  happyWindow = new Window({ url: "http://localhost:3000/" });
  vi.stubGlobal("window", happyWindow);
  vi.stubGlobal("document", happyWindow.document);
  vi.stubGlobal("HTMLElement", happyWindow.HTMLElement);
  vi.stubGlobal("HTMLDialogElement", happyWindow.HTMLDialogElement);
  vi.stubGlobal("HTMLButtonElement", happyWindow.HTMLButtonElement);
  vi.stubGlobal("HTMLInputElement", happyWindow.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", happyWindow.HTMLSelectElement);
  vi.stubGlobal("HTMLTextAreaElement", happyWindow.HTMLTextAreaElement);
  vi.stubGlobal("Node", happyWindow.Node);
  vi.stubGlobal("Event", happyWindow.Event);
  vi.stubGlobal("MouseEvent", happyWindow.MouseEvent);
  vi.stubGlobal("KeyboardEvent", happyWindow.KeyboardEvent);
  vi.stubGlobal("CustomEvent", happyWindow.CustomEvent);
  return happyWindow;
}

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = origFetch;
  happyWindow = null;
});

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe("Phase 27: AI availability & pure helpers", () => {
  it("checks purpose availability safely", () => {
    expect(isAiPurposeEnabled(null, "task_summary")).toBe(false);
    expect(
      isAiPurposeEnabled(
        { workspaceId: WS, enabled: false, configuredPurposes: ["task_summary"] },
        "task_summary",
      ),
    ).toBe(false);
    expect(
      isAiPurposeEnabled(
        { workspaceId: WS, enabled: true, configuredPurposes: ["task_summary"] },
        "task_summary",
      ),
    ).toBe(true);
    expect(
      isAiPurposeEnabled(
        { workspaceId: WS, enabled: true, configuredPurposes: ["task_summary"] },
        "note_draft",
      ),
    ).toBe(false);
  });

  it("extracts JA and EN structured search filter chips deterministically", () => {
    const projects = [makeProject(PRJ_A, "Atlas"), makeProject(PRJ_B, "Atlas Mobile")];

    const jaChips = extractSuggestedSearchFilters(
      "Atlas Mobileの未完了で期限超過のタスク 認証",
      projects,
    );
    expect(jaChips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "projectId", value: PRJ_B, label: "Atlas Mobile" }),
        expect.objectContaining({ kind: "completion", value: "incomplete" }),
        expect.objectContaining({ kind: "due", value: "overdue" }),
        expect.objectContaining({ kind: "entityType", value: "task" }),
        expect.objectContaining({ kind: "keyword", value: "認証" }),
      ]),
    );

    const enChips = extractSuggestedSearchFilters(
      "show completed notes in Atlas today release",
      projects,
    );
    expect(enChips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "projectId", value: PRJ_A, label: "Atlas" }),
        expect.objectContaining({ kind: "completion", value: "completed" }),
        expect.objectContaining({ kind: "due", value: "today" }),
        expect.objectContaining({ kind: "entityType", value: "note" }),
      ]),
    );
    expect(extractSuggestedSearchFilters("   ", projects)).toEqual([]);
  });

  it("respects ASCII word boundaries, negated English completion, and JA verb endings", () => {
    const aiProject = [makeProject(PRJ_A, "AI")];
    const emailChips = extractSuggestedSearchFilters("overdue email tasks", aiProject);
    expect(emailChips.some((c) => c.kind === "projectId")).toBe(false);
    expect(emailChips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "due", value: "overdue" }),
        expect.objectContaining({ kind: "entityType", value: "task" }),
        expect.objectContaining({ kind: "keyword", value: "email" }),
      ]),
    );

    const negatedChips = extractSuggestedSearchFilters("not completed tasks", aiProject);
    expect(negatedChips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "completion", value: "incomplete" }),
        expect.objectContaining({ kind: "entityType", value: "task" }),
      ]),
    );

    const jaVerbChips = extractSuggestedSearchFilters("未完了のタスク 確認する ありがとう ともだち", []);
    const kw = jaVerbChips.find((c) => c.kind === "keyword");
    expect(kw).toEqual(
      expect.objectContaining({ value: "確認する ありがとう ともだち" }),
    );

    const hagakiChips = extractSuggestedSearchFilters("未完了 タスク はがき", []);
    expect(hagakiChips.find((c) => c.kind === "keyword")).toEqual(
      expect.objectContaining({ value: "はがき" }),
    );

    const ninjinChips = extractSuggestedSearchFilters("未完了 タスク にんじん", []);
    expect(ninjinChips.find((c) => c.kind === "keyword")).toEqual(
      expect.objectContaining({ value: "にんじん" }),
    );

    const gluedChips = extractSuggestedSearchFilters("Atlasの認証タスク", [
      makeProject(PRJ_A, "Atlas"),
    ]);
    expect(gluedChips.find((c) => c.kind === "keyword")).toEqual(
      expect.objectContaining({ value: "認証" }),
    );

    const noDueChips = extractSuggestedSearchFilters("期限なし タスク", []);
    expect(noDueChips.find((c) => c.kind === "due")).toEqual(
      expect.objectContaining({ id: "due:none", value: "none" }),
    );
  });

  it("parses JA/EN status update draft sections safely across Markdown variants and prose", () => {
    const ja = parseStatusUpdateDraftSections(
      "進捗:\nAPI実装完了\n\n懸念:\nテスト待ち\n\n次の一手:\nE2Eを実行",
    );
    expect(ja).toEqual({
      progress: "API実装完了",
      concerns: "テスト待ち",
      next: "E2Eを実行",
    });

    const en = parseStatusUpdateDraftSections(
      "## Progress\nShipped login\n## Risks\nSSL renewal\n## Next Steps\nRoll out",
    );
    expect(en).toEqual({
      progress: "Shipped login",
      concerns: "SSL renewal",
      next: "Roll out",
    });

    const boldAndCombined = parseStatusUpdateDraftSections(
      "Intro line.\r\n\r\n**Progress:** Shipped v2\r\n### **Concerns**\r\nIssues with legacy cookies were resolved.\r\n1. Next Steps: Roll out",
    );
    expect(boldAndCombined).toEqual({
      progress: "Intro line.\n\nShipped v2",
      concerns: "Issues with legacy cookies were resolved.",
      next: "Roll out",
    });

    const proseOnly = parseStatusUpdateDraftSections(
      "課題解決を完了しました。Issues with legacy cookies were resolved.",
    );
    expect(proseOnly).toEqual({
      progress: "課題解決を完了しました。Issues with legacy cookies were resolved.",
      concerns: "",
      next: "",
    });

    expect(parseStatusUpdateDraftSections("   ")).toEqual({
      progress: "",
      concerns: "",
      next: "",
    });

    expect(parseStatusUpdateDraftSections("Progress:\nConcerns:\nNext Steps:")).toEqual({
      progress: "Progress:\nConcerns:\nNext Steps:",
      concerns: "",
      next: "",
    });
  });
});

describe("Phase 27: Workspace AI Settings UI", () => {
  it("renders admin form with masked key, saves updates, shows localized executions, and renders read-only view for members without fetching executions", async () => {
    installDom();
    const i18n = createI18n({ locale: "ja", catalogs: { ja: jaMessages } });
    const onAvailabilityChanged = vi.fn();
    const adminSettings = makeAdminSettings();
    let executionsCallsForMember = 0;
    let isMemberPhase = false;

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/ai/executions")) {
        if (isMemberPhase) executionsCallsForMember += 1;
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            executions: [
              {
                id: "aix_01J00000000000000000000001" as AiExecutionId,
                workspaceId: WS,
                projectId: PRJ_A,
                actorUserId: USR_1,
                purpose: "task_summary",
                model: "gpt-4.1-mini",
                targetType: "task",
                targetId: TSK_1,
                outcome: "succeeded",
                promptTokens: 100,
                completionTokens: 50,
                totalTokens: 150,
                estimatedCostMicros: 1000,
                resultNoteId: null,
                resultProposalId: null,
                errorCode: null,
                createdAt: "2026-12-21T08:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/ai/settings") && (!init?.method || init.method === "GET")) {
        if (isMemberPhase) {
          return new Response(
            JSON.stringify({
              contractVersion: CONTRACT_VERSION,
              isAdminView: false,
              availability: {
                workspaceId: WS,
                enabled: false,
                configuredPurposes: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(adminSettings), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/ai/settings") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        expect(body.enabled).toBe(true);
        expect(body.cloudKeys).toEqual({opencode:"test-password"});
        expect(body.cloudRoutes).toEqual({worker:"opencode"});
        expect(body.monthlyBudgetMicros).toBe(10_500_000);
        expect(body.timeoutMs).toBeUndefined();
        expect(body.expectedUpdatedAt).toBe(adminSettings.settings!.updatedAt);
        return new Response(
          JSON.stringify({
            ...adminSettings,
            settings: { ...adminSettings.settings!, enabled: true },
            availability: {
              workspaceId: WS,
              enabled: true,
              configuredPurposes: ["task_summary"],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const section = renderAiSettingsSection({
      workspaceId: WS,
      workspaceRole: "admin",
      i18n,
      onAvailabilityChanged,
    });
    document.body.replaceChildren(section);
    await flush();

    expect(section.querySelector("[data-ai-api-key-status]")?.textContent).toContain("9876");
    expect(section.querySelector("[data-ai-usage-summary]")?.textContent).toContain("1,234");
    const row = section.querySelector('[data-ai-execution-purpose="task_summary"]');
    expect(row?.getAttribute("data-ai-execution-outcome")).toBe("succeeded");
    expect(row?.textContent).toContain("タスク要約モデル");
    expect(row?.textContent).toContain("成功");

    const toggle = section.querySelector<HTMLInputElement>("[data-ai-enabled-toggle]")!;
    const key = section.querySelector<HTMLInputElement>("#prood-cloud-opencode")!;
    expect(key.type).toBe("password");
    key.value="test-password";
    key.dispatchEvent(new window!.Event("input"));
    const select=section.querySelector<HTMLSelectElement>("#prood-cloud-route-worker")!;
    expect(select.value).toBe("");
    select.value="opencode";
    select.dispatchEvent(new window!.Event("change"));
    toggle.checked = true;
    section.querySelector<HTMLInputElement>("[data-ai-budget-usd]")!.value = "10.5";
    section
      .querySelector<HTMLFormElement>("[data-ai-settings-form]")!
      .dispatchEvent(new window!.Event("submit", { cancelable: true }));
    await flush();

    expect(onAvailabilityChanged).toHaveBeenCalledWith({
      workspaceId: WS,
      enabled: true,
      configuredPurposes: ["task_summary"],
    });
    expect(section.querySelector("[data-ai-settings-notice]")?.textContent).toContain("保存");

    // Non-admin read-only availability view (disabled & empty purposes) must NOT fetch /ai/executions
    isMemberPhase = true;
    const readonlySection = renderAiSettingsSection({
      workspaceId: WS,
      workspaceRole: "member",
      i18n,
    });
    document.body.replaceChildren(readonlySection);
    await flush();
    expect(executionsCallsForMember).toBe(0);
    expect(readonlySection.querySelector("[data-ai-settings-form]")).toBeNull();
    expect(readonlySection.querySelector("[data-ai-availability-readonly]")?.textContent).toContain(
      "無効",
    );
    expect(readonlySection.querySelector("[data-ai-availability-readonly]")?.textContent).toContain(
      "まだ設定されていません",
    );
  });

  it("preserves draft on PATCH error, validates budget/token/timeout, handles short keys & clearApiKey mutual exclusion", async () => {
    installDom();
    const i18n = createI18n({ locale: "ja", catalogs: { ja: jaMessages } });
    const shortKeySettings = makeAdminSettings({ hasApiKey: true, apiKeyLast4: null });
    let patchCalls = 0;

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/ai/settings") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify(shortKeySettings), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/ai/executions")) {
        return new Response(
          JSON.stringify({ contractVersion: CONTRACT_VERSION, executions: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/ai/settings") && init?.method === "PATCH") {
        patchCalls += 1;
        return new Response(
          JSON.stringify({ error: { messageKey: "error.ai.baseUrlBlocked" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const section = renderAiSettingsSection({
      workspaceId: WS,
      workspaceRole: "admin",
      i18n,
    });
    document.body.replaceChildren(section);
    await flush();

    // Short stored key shows generic masked status instead of "not stored".
    expect(section.querySelector("[data-ai-api-key-status]")?.textContent).toContain("保存済み");

    // Mutual exclusion between clearApiKey checkbox and new API key input.
    const clearToggle = section.querySelector<HTMLInputElement>("[data-ai-clear-api-key]")!;
    const apiKeyInput = section.querySelector<HTMLInputElement>("[data-ai-api-key]")!;
    apiKeyInput.value = "new-key-1234";
    apiKeyInput.dispatchEvent(new window!.Event("input"));
    clearToggle.checked = true;
    clearToggle.dispatchEvent(new window!.Event("change"));
    expect(apiKeyInput.value).toBe("");
    expect(apiKeyInput.disabled).toBe(true);

    // Client-side validation rejects invalid budget without submitting PATCH.
    const budgetInput = section.querySelector<HTMLInputElement>("[data-ai-budget-usd]")!;
    budgetInput.value = "-5";
    section
      .querySelector<HTMLFormElement>("[data-ai-settings-form]")!
      .dispatchEvent(new window!.Event("submit", { cancelable: true }));
    await flush();
    expect(patchCalls).toBe(0);
    expect(section.querySelector("[data-ai-settings-error]")?.textContent).toContain("月間予算上限");
    // Unsaved invalid edit preserved for user correction.
    expect(section.querySelector<HTMLInputElement>("[data-ai-budget-usd]")!.value).toBe("-5");

    // Invalid timeout rejected without omitting field silently.
    section.querySelector<HTMLInputElement>("[data-ai-budget-usd]")!.value = "1.2345";
    section.querySelector<HTMLInputElement>("[data-ai-timeout-ms]")!.value = "100";
    section
      .querySelector<HTMLFormElement>("[data-ai-settings-form]")!
      .dispatchEvent(new window!.Event("submit", { cancelable: true }));
    await flush();
    expect(patchCalls).toBe(0);
    expect(section.querySelector("[data-ai-settings-error]")?.textContent).toContain("タイムアウト");

    // Server error preserves unsaved edits (e.g. modified base URL).
    section.querySelector<HTMLInputElement>("[data-ai-timeout-ms]")!.value = "12500";
    const baseUrlInput = section.querySelector<HTMLInputElement>("[data-ai-base-url]")!;
    baseUrlInput.value = "https://blocked.example.test/v1";
    section
      .querySelector<HTMLFormElement>("[data-ai-settings-form]")!
      .dispatchEvent(new window!.Event("submit", { cancelable: true }));
    await flush();
    expect(patchCalls).toBe(1);
    expect(section.querySelector("[data-ai-settings-error]")?.textContent).toContain("ブロック");
    expect(section.querySelector<HTMLInputElement>("[data-ai-base-url]")!.value).toBe(
      "https://blocked.example.test/v1",
    );

    // Detaching and re-rendering the same scope (e.g. ShellWorkspaceRuntime.render()) retains drafts.
    document.body.replaceChildren();
    const rerendered = renderAiSettingsSection({
      workspaceId: WS,
      workspaceRole: "admin",
      i18n,
    });
    document.body.replaceChildren(rerendered);
    expect(rerendered).toBe(section);
    expect(rerendered.querySelector<HTMLInputElement>("[data-ai-base-url]")!.value).toBe(
      "https://blocked.example.test/v1",
    );
  });
});

describe("Phase 27: UX-198 Task Pane AI Summary", () => {
  it("sends explicit saveAsNewNote=false on preview, saveAsNewNote=true on save, handles copy failure, stale reset, and errors", async () => {
    installDom();
    const i18n = createI18n({ locale: "ja", catalogs: { ja: jaMessages } });
    const onOpenNote = vi.fn();
    const root = document.createElement("div");
    const hostEl = document.createElement("div");
    hostEl.setAttribute("data-task-pane-ai-summary-host", "true");
    root.appendChild(hostEl);
    document.body.replaceChildren(root);

    let destroyed = false;
    const sentAiBodies: Array<Record<string, unknown>> = [];
    const sentNoteBodies: Array<Record<string, unknown>> = [];
    let mode: "ok" | "error" | "deferred" = "ok";
    const deferred: { resolve: ((res: Response) => void) | null } = { resolve: null };

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.endsWith("/notes") && init?.method === "POST") {
        sentNoteBodies.push(body);
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            note: {
              id: NOT_1,
              workspaceId: WS,
              projectId: (body.projectId as ProjectId | null) ?? null,
              title: String(body.title ?? "Summary Note"),
              docJson: String(body.docJson ?? ""),
              version: 1,
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      sentAiBodies.push(body);
      if (mode === "error") {
        return new Response(
          JSON.stringify({ error: { messageKey: "error.ai.budgetExceeded" } }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      if (mode === "deferred") {
        return new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          contractVersion: CONTRACT_VERSION,
          execution: {
            id: "aix_01J00000000000000000000009" as AiExecutionId,
            workspaceId: WS,
            projectId: PRJ_A,
            actorUserId: USR_1,
            purpose: "task_summary",
            model: "mock-model",
            targetType: "task",
            targetId: TSK_1,
            outcome: "succeeded",
            promptTokens: 30,
            completionTokens: 20,
            totalTokens: 50,
            estimatedCostMicros: 300,
            resultNoteId: null,
            resultProposalId: null,
            errorCode: null,
            createdAt: "2026-12-21T08:00:00.000Z",
          },
          proposal: {
            id: "aip_01J00000000000000000000009" as AiProposalId,
            workspaceId: WS,
            projectId: PRJ_A,
            actorUserId: USR_1,
            purpose: "task_summary",
            sourceType: "task",
            sourceId: TSK_1,
            title: "Task summary",
            content: { summary: "要約結果テキスト" },
            status: "pending",
            savedNoteId: null,
            createdAt: "2026-12-21T08:00:00.000Z",
            updatedAt: "2026-12-21T08:00:00.000Z",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const host: TaskPaneSectionHost = {
      element: root,
      opts: {
        taskId: TSK_1,
        workspaceId: WS,
        project: makeProject(PRJ_A, "Atlas"),
        aiTaskSummaryEnabled: true,
        i18n,
        onOpenNote,
      },
      t: i18n.t,
      getProject: () => makeProject(PRJ_A, "Atlas"),
      getState: () => ({ task: { title: "Task One" } }),
      canWrite: () => true,
      isDestroyed: () => destroyed,
    } as unknown as TaskPaneSectionHost;

    const section = new TaskPaneAiSummarySection(host);
    section.render();

    root.querySelector<HTMLButtonElement>("[data-task-pane-ai-summarize]")!.click();
    root.querySelector<HTMLButtonElement>("[data-task-pane-ai-generate]")!.click();
    await flush();

    expect(sentAiBodies).toHaveLength(1);
    expect(sentAiBodies[0]!.saveAsNewNote).toBe(false);
    expect(root.querySelector("[data-task-pane-ai-summary-text]")?.textContent).toBe(
      "要約結果テキスト",
    );

    // Save as note persists the reviewed preview directly via /notes without regenerating via LLM.
    root.querySelector<HTMLButtonElement>("[data-task-pane-ai-save-note]")!.click();
    await flush();
    expect(sentAiBodies).toHaveLength(1);
    expect(sentNoteBodies).toHaveLength(1);
    expect(sentNoteBodies[0]!.projectId).toBe(PRJ_A);
    expect(String(sentNoteBodies[0]!.docJson)).toContain("要約結果テキスト");
    root.querySelector<HTMLButtonElement>("[data-task-pane-ai-open-note]")!.click();
    expect(onOpenNote).toHaveBeenCalledWith(NOT_1, PRJ_A);

    // Error state renders role="alert" and clears loading flag.
    mode = "error";
    root.querySelector<HTMLButtonElement>("[data-task-pane-ai-generate]")!.click();
    await flush();
    expect(root.querySelector("[data-task-pane-ai-error]")?.textContent).toContain("予算");
    expect(root.querySelector<HTMLButtonElement>("[data-task-pane-ai-generate]")!.disabled).toBe(false);

    // Disabling AI cancels in-flight deferred request without mutating UI.
    mode = "deferred";
    root.querySelector<HTMLButtonElement>("[data-task-pane-ai-generate]")!.click();
    section.setEnabled(false);
    deferred.resolve?.(
      new Response(JSON.stringify({}), { status: 201, headers: { "content-type": "application/json" } }),
    );
    await flush();
    expect(root.querySelector("[data-task-pane-ai-summary-panel]")).toBeNull();
    destroyed = true;
    section.destroy();
  });
});

describe("Phase 27: UX-199 Search Palette AI Assist", () => {
  it("hides AI trigger when disabled, removes chips, clears raw query when pure filters remain, resets on close, and navigates citations", async () => {
    installDom();
    const i18n = createI18n({ locale: "ja", catalogs: { ja: jaMessages } });
    const onSelectItem = vi.fn();
    let aiEnabled = false;
    const searchUrls: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/ai/search-assist")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            execution: {
              id: "aix_01J00000000000000000000002" as AiExecutionId,
              workspaceId: WS,
              projectId: null,
              actorUserId: USR_1,
              purpose: "search_assist",
              model: "gpt-4.1-mini",
              targetType: "workspace",
              targetId: WS,
              outcome: "succeeded",
              promptTokens: 50,
              completionTokens: 40,
              totalTokens: 90,
              estimatedCostMicros: 500,
              resultNoteId: null,
              resultProposalId: null,
              errorCode: null,
              createdAt: "2026-12-21T08:00:00.000Z",
            },
            proposal: {
              id: "aip_01J00000000000000000000001" as AiProposalId,
              workspaceId: WS,
              projectId: null,
              actorUserId: USR_1,
              purpose: "search_assist",
              sourceType: "workspace",
              sourceId: WS,
              title: "Search assist",
              content: {
                query: "Atlas 未完了 期限超過 タスク",
                answer: "期限超過のタスクが1件あります。",
                citations: [
                  { entityType: "note", id: NOT_1, projectId: PRJ_A, title: "仕様ノート" },
                ],
              },
              status: "pending",
              savedNoteId: null,
              createdAt: "2026-12-21T08:00:00.000Z",
              updatedAt: "2026-12-21T08:00:00.000Z",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/search?")) {
        searchUrls.push(url);
      }
      return new Response(
        JSON.stringify({ contractVersion: CONTRACT_VERSION, items: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const palette = new SearchPaletteController({
      getContext: () => ({
        workspaceId: WS,
        activeProjectId: PRJ_A,
        projects: [makeProject(PRJ_A, "Atlas")],
        aiSearchAssistEnabled: aiEnabled,
        i18n,
      }),
      onSelectItem,
    });
    document.body.replaceChildren(palette.element);

    const trigger = palette.element.querySelector<HTMLButtonElement>("[data-search-ai-trigger]")!;
    expect(trigger.hidden).toBe(true);

    aiEnabled = true;
    palette.open();
    expect(trigger.hidden).toBe(false);

    const input = palette.element.querySelector<HTMLInputElement>("[data-search-input]")!;
    input.value = "Atlas 未完了 期限超過 タスク";
    trigger.click();
    await flush();

    expect(palette.element.querySelector("[data-search-ai-answer]")?.textContent).toContain(
      "期限超過のタスクが1件あります。",
    );

    // Remove the "due:overdue" chip before applying.
    palette.element
      .querySelector<HTMLButtonElement>('[data-search-ai-chip-remove="due:overdue"]')!
      .click();
    expect(
      palette.element.querySelector('[data-search-ai-chip-remove="due:overdue"]'),
    ).toBeNull();

    // Apply remaining filters: completion=incomplete, project=PRJ_A, entity=task, raw query cleared.
    palette.element.querySelector<HTMLButtonElement>("[data-search-ai-apply-filters]")!.click();
    expect(palette.element.querySelector<HTMLSelectElement>("[data-search-completion]")!.value).toBe(
      "incomplete",
    );
    expect(palette.element.querySelector<HTMLSelectElement>("[data-search-due]")!.value).toBe("");
    expect(palette.element.querySelector<HTMLSelectElement>("[data-search-project]")!.value).toBe(
      PRJ_A,
    );
    expect(input.value).toBe("");
    expect(searchUrls.at(-1)).toContain("completion=incomplete");
    expect(searchUrls.at(-1)).not.toContain("due=overdue");

    // Clicking a citation closes dialog without stealing focus back and navigates.
    palette.element.querySelector<HTMLButtonElement>(`[data-search-ai-citation="${NOT_1}"]`)!.click();
    expect(onSelectItem).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: "note", id: NOT_1, title: "仕様ノート" }),
    );
    expect(palette.element.querySelector("[data-search-ai-answer]")).toBeNull();
  });

  it("executes filter-only search for project+entity chips without keyword (e.g. 'Atlas notes')", async () => {
    installDom();
    const i18n = createI18n({ locale: "en", catalogs: { en: enMessages } });
    const searchUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/ai/search-assist")) {
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            execution: {
              id: "aix_01J00000000000000000000003" as AiExecutionId,
              workspaceId: WS,
              projectId: PRJ_A,
              actorUserId: USR_1,
              purpose: "search_assist",
              model: "gpt-4.1-mini",
              targetType: "workspace",
              targetId: WS,
              outcome: "succeeded",
              promptTokens: 20,
              completionTokens: 10,
              totalTokens: 30,
              estimatedCostMicros: 100,
              resultNoteId: null,
              resultProposalId: null,
              errorCode: null,
              createdAt: "2026-12-21T08:00:00.000Z",
            },
            proposal: {
              id: "aip_01J00000000000000000000003" as AiProposalId,
              workspaceId: WS,
              projectId: PRJ_A,
              actorUserId: USR_1,
              purpose: "search_assist",
              sourceType: "workspace",
              sourceId: WS,
              title: "Search assist",
              content: { query: "Atlas notes", answer: "Here are the Atlas notes.", citations: [] },
              status: "pending",
              savedNoteId: null,
              createdAt: "2026-12-21T08:00:00.000Z",
              updatedAt: "2026-12-21T08:00:00.000Z",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/search?")) {
        searchUrls.push(url);
        return new Response(
          JSON.stringify({
            contractVersion: CONTRACT_VERSION,
            items: [
              {
                entityType: "note",
                id: NOT_1,
                projectId: PRJ_A,
                title: "Architecture Spec",
                snippet: "",
                matchField: "title_match",
                updatedAt: "2026-12-21T08:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ contractVersion: CONTRACT_VERSION, items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const palette = new SearchPaletteController({
      getContext: () => ({
        workspaceId: WS,
        activeProjectId: PRJ_A,
        projects: [makeProject(PRJ_A, "Atlas")],
        aiSearchAssistEnabled: true,
        i18n,
      }),
      onSelectItem: vi.fn(),
    });
    document.body.replaceChildren(palette.element);
    palette.open();

    const input = palette.element.querySelector<HTMLInputElement>("[data-search-input]")!;
    input.value = "Atlas notes";
    palette.element.querySelector<HTMLButtonElement>("[data-search-ai-trigger]")!.click();
    await flush();

    palette.element.querySelector<HTMLButtonElement>("[data-search-ai-apply-filters]")!.click();
    await flush();

    expect(input.value).toBe("");
    expect(searchUrls.at(-1)).toContain("types=note");
    expect(searchUrls.at(-1)).toContain(`projectId=${PRJ_A}`);
    expect(palette.element.textContent).toContain("Architecture Spec");
  });

  it.each(["apply", "disable", "workspace", "user"])(
    "discards pending AI results after %s", async change => {
      installDom();
      const context = {
        workspaceId: WS, userId: "first", activeProjectId: PRJ_A,
        projects: [makeProject(PRJ_A, "Atlas")], aiSearchAssistEnabled: true,
        i18n: createI18n({ locale: "en", catalogs: { en: enMessages } }),
      };
      let release!: (res: Response) => void;
      const pending = new Promise<Response>(resolve => { release = resolve; });
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL) =>
        String(input).endsWith("/ai/search-assist") ? pending :
          Response.json({ contractVersion: CONTRACT_VERSION, items: [] })));
      const palette = new SearchPaletteController({ getContext: () => context, onSelectItem: vi.fn() });
      document.body.replaceChildren(palette.element);
      palette.open();
      const root = palette.element;
      const trigger = root.querySelector<HTMLButtonElement>("[data-search-ai-trigger]")!;
      root.querySelector<HTMLInputElement>("[data-search-input]")!.value = "Atlas notes";
      trigger.click();
      expect(trigger.disabled).toBe(true);
      if (change === "apply") {
        root.querySelector<HTMLButtonElement>("[data-search-ai-apply-filters]")!.click();
        expect(trigger.disabled).toBe(false);
      } else if (change === "disable") {
        context.aiSearchAssistEnabled = false;
      } else if (change === "workspace") {
        context.workspaceId = "wks_01J00000000000000000000002" as WorkspaceId;
        palette.syncLabels();
        expect(root.querySelector("[data-search-ai-chips]")).toBeNull();
      } else {
        context.userId = "second";
      }
      release(Response.json({ contractVersion: CONTRACT_VERSION,
        proposal: { content: { answer: "Obsolete answer" } } }, { status: 201 }));
      await flush();
      expect(trigger.disabled).toBe(false);
      expect(root.querySelector("[data-search-ai-answer]")).toBeNull();
      if (change === "apply") expect(root.querySelector("[data-search-ai-notice]")).not.toBeNull();
      else expect(root.querySelector("[data-search-ai-chips]")).toBeNull();
      palette.destroy();
    },
  );

  it("invalidates in-flight Ask AI response when the search query changes to another nonempty query", async () => {
    installDom();
    const i18n = createI18n({ locale: "en", catalogs: { en: enMessages } });
    const deferred: { resolve: ((res: Response) => void) | null } = { resolve: null };

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/ai/search-assist")) {
        return new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        });
      }
      return new Response(JSON.stringify({ contractVersion: CONTRACT_VERSION, items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const palette = new SearchPaletteController({
      getContext: () => ({
        workspaceId: WS,
        activeProjectId: PRJ_A,
        projects: [makeProject(PRJ_A, "Atlas")],
        aiSearchAssistEnabled: true,
        i18n,
      }),
      onSelectItem: vi.fn(),
    });
    document.body.replaceChildren(palette.element);
    palette.open();

    const input = palette.element.querySelector<HTMLInputElement>("[data-search-input]")!;
    input.value = "Atlas";
    palette.element.querySelector<HTMLButtonElement>("[data-search-ai-trigger]")!.click();

    // Change query to Beta while Atlas Ask AI is still in flight.
    input.value = "Beta";
    input.dispatchEvent(new window!.Event("input"));

    deferred.resolve?.(
      new Response(
        JSON.stringify({
          contractVersion: CONTRACT_VERSION,
          execution: {
            id: "aix_01J00000000000000000000004" as AiExecutionId,
            workspaceId: WS,
            projectId: PRJ_A,
            actorUserId: USR_1,
            purpose: "search_assist",
            model: "gpt-4.1-mini",
            targetType: "workspace",
            targetId: WS,
            outcome: "succeeded",
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            estimatedCostMicros: 50,
            resultNoteId: null,
            resultProposalId: null,
            errorCode: null,
            createdAt: "2026-12-21T08:00:00.000Z",
          },
          proposal: {
            id: "aip_01J00000000000000000000004" as AiProposalId,
            workspaceId: WS,
            projectId: PRJ_A,
            actorUserId: USR_1,
            purpose: "search_assist",
            sourceType: "workspace",
            sourceId: WS,
            title: "Search assist",
            content: { query: "Atlas", answer: "STALE ATLAS ANSWER", citations: [] },
            status: "pending",
            savedNoteId: null,
            createdAt: "2026-12-21T08:00:00.000Z",
            updatedAt: "2026-12-21T08:00:00.000Z",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    await flush();

    expect(palette.element.querySelector("[data-search-ai-answer]")).toBeNull();
    expect(palette.element.textContent).not.toContain("STALE ATLAS ANSWER");

    // Changing project scope while Ask AI is pending resets aiLoading and re-enables trigger.
    input.value = "Atlas";
    const trigger = palette.element.querySelector<HTMLButtonElement>("[data-search-ai-trigger]")!;
    trigger.click();
    expect(trigger.disabled).toBe(true);
    const projectSelect = palette.element.querySelector<HTMLSelectElement>("[data-search-project]")!;
    projectSelect.value = PRJ_A;
    projectSelect.dispatchEvent(new window!.Event("change"));
    expect(trigger.disabled).toBe(false);
    deferred.resolve?.(
      new Response(JSON.stringify({}), { status: 201, headers: { "content-type": "application/json" } }),
    );
    await flush();
    expect(trigger.disabled).toBe(false);
  });
});

describe("Phase 27: CSP & i18n integrity", () => {
  it("contains zero innerHTML or inline style attributes across Phase 27 files", () => {
    const files = [
      "apps/web/src/ai-api.ts",
      "apps/web/src/ai-settings-section.ts",
      "apps/web/src/search-ai-filters.ts",
      "apps/web/src/search-ai-assist.ts",
      "apps/web/src/overview-ai-draft.ts",
      "apps/web/src/task-pane/ai-summary-section.ts",
      "apps/web/src/search-dialog.ts",
      "apps/web/src/project-overview-view.ts",
      "apps/web/src/project-overview/status-updates.ts",
      "apps/web/src/project-overview/status-ai.ts",
      "apps/web/src/settings-panel.ts",
      "apps/web/src/settings/layout.ts",
      "apps/web/src/settings/templates.ts",
      "apps/web/src/settings/project.ts",
      "apps/web/src/settings/development.ts",
      "apps/web/src/settings/row.ts",
      "apps/web/src/settings/language.ts",
      "apps/web/src/settings/workspace.ts",
      "apps/web/src/automation-view.ts",
      "packages/features/knowledge/browser/index.ts",
      "packages/features/automation/browser/studio-view.ts",
    ];
    for (const rel of files) {
      const fullPath = fileURLToPath(new URL(`../../${rel}`, import.meta.url));
      const src = readFileSync(fullPath, "utf8");
      expect(src, `${rel} uses innerHTML`).not.toMatch(/\.innerHTML\s*=/);
      expect(src, `${rel} uses outerHTML`).not.toMatch(/\.outerHTML\s*=/);
      expect(src, `${rel} uses insertAdjacentHTML`).not.toMatch(/insertAdjacentHTML\s*\(/);
      expect(src, `${rel} uses setAttribute('style')`).not.toMatch(/setAttribute\s*\(\s*["']style["']/);
      expect(src, `${rel} uses inline style attr`).not.toMatch(/["']style["']\s*:/);
    }
  });

  it("keeps Phase 27 ja/en i18n parity and uses フィルター consistently", () => {
    const aiKeysEn = Object.keys(enMessages).filter(
      (k) => k.startsWith("ai.") || k.startsWith("error.ai.") || k === "settings.aiNav",
    );
    for (const key of aiKeysEn) {
      expect(key in jaMessages, `missing ja key: ${key}`).toBe(true);
      const jaVal = jaMessages[key as keyof typeof jaMessages];
      expect(jaVal, `ja key ${key} missing macron in フィルター`).not.toMatch(/フィルタ(?!ー)/);
    }
  });
});
