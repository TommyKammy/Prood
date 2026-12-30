import { expect, test, type Page } from "@playwright/test";
import type { LlmGatewayPort } from "@prood/application";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  USER_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  inviteUser,
  startE2EServer,
  type E2EServer,
} from "./helpers.js";

async function loginPage(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

function attachErrorCollectors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      errors.push(`csp-console: ${msg.text()}`);
    }
  });
  return errors;
}

interface MockGatewayMode {
  failMode?: "none" | "invalid_rule" | "provider_error";
  calls?: number;
}

function createMockLlmGateway(mode: MockGatewayMode = {}): LlmGatewayPort {
  return {
    async listCloudModels(provider) {
      return provider === "openai" ? ["gpt-6-luna","gpt-6.2-sol","text-embedding-3-small"]
        : ["deepseek-v4.1-flash","glm-5.3-flash"];
    },
    async validateBaseUrl() {
      // Allow test mock URL without outbound DNS resolution.
    },
    async completeChat(request) {
      mode.calls = (mode.calls ?? 0) + 1;
      if (mode.failMode === "provider_error") {
        throw new Error("Mock AI gateway outage");
      }
      const joined = request.messages.map((m) => m.content).join("\n");
      if (request.responseFormatJson || /automation rule/i.test(joined)) {
        if (mode.failMode === "invalid_rule") {
          return {
            content: "{ invalid json",
            model: request.model,
            promptTokens: 20,
            completionTokens: 10,
            totalTokens: 30,
            estimatedCostMicros: 200,
          };
        }
        return {
          content: JSON.stringify({
            name: "AI Auto Assign",
            definition: {
              when: "task.created",
              action: {
                field: "statusId",
                value: request.messages[1]?.content.match(/sts_[A-Za-z0-9]+/)?.[0] ?? null,
              },
            },
          }),
          model: request.model,
          promptTokens: 60,
          completionTokens: 40,
          totalTokens: 100,
          estimatedCostMicros: 1200,
        };
      }
      if (/search/i.test(joined) && /citations|candidates|Question/i.test(joined)) {
        return {
          content: "Based on the authorized tasks, AI Task Alpha is ready for review.",
          model: request.model,
          promptTokens: 50,
          completionTokens: 20,
          totalTokens: 70,
          estimatedCostMicros: 800,
        };
      }
      if (/Progress:|進捗:/.test(joined) && /Concerns:|懸念:/.test(joined)) {
        return {
          content:
            "Progress:\nAI Task Alpha progressed smoothly.\n\nConcerns:\nFinal E2E sign-off pending.\n\nNext Steps:\nComplete review and publish.",
          model: request.model,
          promptTokens: 70,
          completionTokens: 35,
          totalTokens: 105,
          estimatedCostMicros: 1100,
        };
      }
      if (/draft a note|note draft|meeting notes/i.test(joined)) {
        return {
          content: "Drafted note line one.\nDrafted note line two.",
          model: request.model,
          promptTokens: 45,
          completionTokens: 25,
          totalTokens: 70,
          estimatedCostMicros: 700,
        };
      }
      return {
        content: "Summary: AI Task Alpha is on track with no blockers.",
        model: request.model,
        promptTokens: 40,
        completionTokens: 20,
        totalTokens: 60,
        estimatedCostMicros: 600,
      };
    },
  };
}

async function listNotesCount(
  server: E2EServer,
  jar: Awaited<ReturnType<typeof bootstrapAdmin>>,
  workspaceId: string,
): Promise<number> {
  const res = await api<{ notes: Array<{ id: string }> }>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/notes`,
    { jar },
  );
  expect(res.status).toBe(200);
  return res.data.notes.length;
}

async function enableAiInSettings(page: Page, server: E2EServer, wsId: string, projectId: string) {
  await page.goto(`${server.baseURL}/?workspace=${wsId}&project=${projectId}&view=settings`);
  await page.locator('[data-settings-category="ai"]').click();
  await expect(page.locator("[data-ai-settings-form]")).toBeVisible();
  const active = page.locator('[data-settings-category="ai"][aria-current="page"]');
  await expect(active).toHaveCSS("box-shadow", "none");
  await expect(active).toHaveCSS("border-inline-start-width", "0px");
  await page.locator("[data-ai-enabled-toggle]").check();
  await page.locator("details:has([data-ai-provider-select]) > summary").click();
  await page.locator("[data-ai-provider-select]").selectOption("openai_compatible");
  await page.locator("[data-ai-base-url]").fill("https://ai.example.test/v1");
  await page.locator("[data-ai-api-key]").fill("sk-test-secret-key-4321");
  await page.locator('[data-ai-model="task_summary"]').fill("mock-model");
  await page.locator('[data-ai-model="note_draft"]').fill("mock-model");
  await page.locator('[data-ai-model="search_assist"]').fill("mock-model");
  await page.locator('[data-ai-model="automation_rule_draft"]').fill("mock-model");
  await page.locator("[data-ai-settings-save]").click();
  await expect(page.locator("[data-ai-settings-notice]")).toBeVisible();
  await expect(page.locator("[data-ai-api-key-status]")).toContainText("4321");
}

test("Phase 27: Admin AI Gateway settings, live propagation, and UX-198..202 flows", async ({
  page,
}) => {
  const gatewayMode: MockGatewayMode = { calls: 0 };
  const server = await startE2EServer({ llmGateway: createMockLlmGateway(gatewayMode) });
  const errors = attachErrorCollectors(page);

  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "AI Workspace", "ai-ws");
    const project = await createProject(server, jar, ws.id, "AI Project");
    const task = await createTask(server, jar, project.id, {
      title: "AI Task Alpha",
      description: "Verify Phase 27 AI UI integration",
    });

    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);

    // 1. Before enabling AI, triggers across all 5 surfaces are strictly hidden.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
    await expect(page.locator(`[data-task-row="${task.id}"]`)).toBeVisible();
    await page.locator(`[data-inline-edit-title="${task.id}"]`).click();
    await expect(page.locator("[data-task-pane]")).toBeVisible();
    await expect(page.locator("[data-task-pane-ai-summarize]")).toHaveCount(0);
    await page.locator("[data-task-pane-close]").click();

    await page.locator("[data-search-trigger], [data-open-search]").first().click();
    await expect(page.locator("[data-search-input]")).toBeVisible();
    await expect(page.locator("[data-search-ai-trigger]")).toBeHidden();
    await page.locator("[data-search-close]").click();

    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=notes`);
    await expect(page.locator("[data-knowledge-ai-draft-btn]")).toBeHidden();

    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=automation`);
    await expect(page.locator("[data-auto-ai-draft-box]")).toHaveCount(0);

    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=overview`);
    await page.locator("[data-overview-new-update]").click();
    await expect(page.locator("[data-overview-ai-draft-btn]")).toHaveCount(0);

    // 2. Enable AI in Settings -> Workspace -> AI Gateway, then navigate via SPA UI (no reload).
    await enableAiInSettings(page, server, ws.id, project.id);

    // 3. UX-198: Preview creates 0 notes; Save as note creates 1 and Open note opens it.
    await page.locator('[data-view-tab="list"], a[href*="view=list"], button[data-nav-view="list"]').first().click();
    await expect(page.locator(`[data-task-row="${task.id}"]`)).toBeVisible();
    await page.locator(`[data-inline-edit-title="${task.id}"]`).click();
    await expect(page.locator("[data-task-pane-ai-summarize]")).toBeVisible();
    await page.locator("[data-task-pane-ai-summarize]").click();
    await page.locator("[data-task-pane-ai-generate]").click();
    await expect(page.locator("[data-task-pane-ai-summary-text]")).toContainText(
      "AI Task Alpha is on track",
    );
    await expect(page.locator("[data-task-pane-ai-open-note]")).toHaveCount(0);
    expect(await listNotesCount(server, jar, ws.id)).toBe(0);

    const callsBeforeSaveSummary = gatewayMode.calls ?? 0;
    await page.locator("[data-task-pane-ai-save-note]").click();
    await expect(page.locator("[data-task-pane-ai-open-note]")).toBeVisible();
    expect(gatewayMode.calls).toBe(callsBeforeSaveSummary);
    expect(await listNotesCount(server, jar, ws.id)).toBe(1);
    await page.locator("[data-task-pane-ai-open-note]").click();
    await expect(page.locator("[data-knowledge-ai-draft-btn]")).toBeVisible();
    await expect(page.locator("nobita-editor")).toContainText("AI Task Alpha is on track");

    // 4. UX-199: Chip removal + apply filters, and citation click navigation.
    await page.locator("[data-search-trigger], [data-open-search]").first().click();
    await page.locator("[data-search-input]").fill("incomplete overdue tasks in AI Project Alpha");
    await page.locator("[data-search-ai-trigger]").click();
    await expect(page.locator("[data-search-ai-answer]")).toContainText(
      "AI Task Alpha is ready for review",
    );
    await page.locator('[data-search-ai-chip-remove="due:overdue"]').click();
    await page.locator("[data-search-ai-apply-filters]").click();
    await expect(page.locator("[data-search-completion]")).toHaveValue("incomplete");
    await expect(page.locator("[data-search-due]")).toHaveValue("");
    await expect(page.locator("[data-search-project]")).toHaveValue(project.id);

    // Filter-only query ("AI Project notes") executes search end-to-end after clearing keyword.
    await page.locator("[data-search-input]").fill("AI Project notes");
    await page.locator("[data-search-ai-trigger]").click();
    await expect(page.locator("[data-search-ai-apply-filters]")).toBeVisible();
    await page.locator("[data-search-ai-apply-filters]").click();
    await expect(page.locator("[data-search-input]")).toHaveValue("");
    await expect(page.locator("[data-search-dialog]")).toContainText("AI Summary");

    // Query matching real task title returns backend citation and clicking opens task pane.
    await page.locator("[data-search-input]").fill("AI Task Alpha");
    await page.locator("[data-search-ai-trigger]").click();
    await expect(page.locator(`[data-search-ai-citation="${task.id}"]`)).toBeVisible();
    await page.locator(`[data-search-ai-citation="${task.id}"]`).click();
    await expect(page.locator("[data-task-pane]")).toBeVisible();
    await expect(page.locator("[data-task-pane]")).toContainText(task.id);
    await expect(page.locator("[data-task-pane-title]")).toHaveValue("AI Task Alpha");

    // 5. UX-200: Preview creates 0 notes; Discard leaves 0; Insert & Undo persist; Save as new note works.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=notes`);
    await page.locator("[data-knowledge-create], button:has-text('New note')").first().click();
    await expect(page.locator("nobita-editor")).toBeVisible();
    await expect.poll(() => listNotesCount(server, jar, ws.id)).toBe(2);
    const initialNotesCount = await listNotesCount(server, jar, ws.id);
    await page.locator("[data-knowledge-ai-draft-btn]").click();
    await page.locator("[data-knowledge-ai-prompt]").fill("Draft meeting notes for Alpha");
    await page.locator("[data-knowledge-ai-generate]").click();
    await expect(page.locator("[data-knowledge-ai-preview]")).toContainText("Drafted note line one");
    expect(await listNotesCount(server, jar, ws.id)).toBe(initialNotesCount);

    await page.locator("[data-knowledge-ai-discard]").click();
    await expect(page.locator("[data-knowledge-ai-preview]")).toHaveCount(0);
    expect(await listNotesCount(server, jar, ws.id)).toBe(initialNotesCount);

    await page.locator("[data-knowledge-ai-generate]").click();
    await expect(page.locator("[data-knowledge-ai-preview]")).toContainText("Drafted note line one");
    await page.locator("[data-knowledge-ai-insert]").click();
    await expect(page.locator("[data-knowledge-ai-undo-bar]")).toBeVisible();
    await expect(page.locator("nobita-editor")).toContainText("Drafted note line one");

    await page.locator("[data-knowledge-ai-undo]").click();
    await expect(page.locator("[data-knowledge-ai-undo-bar]")).toHaveCount(0);
    await expect(page.locator("nobita-editor")).not.toContainText("Drafted note line one");

    await page.locator("[data-knowledge-ai-draft-btn]").click();
    await page.locator("[data-knowledge-ai-title]").fill("Saved AI Note");
    await page.locator("[data-knowledge-ai-prompt]").fill("Draft meeting notes for Beta");
    await page.locator("[data-knowledge-ai-generate]").click();
    await expect(page.locator("[data-knowledge-ai-preview]")).toContainText("Drafted note line one");
    const callsBeforeSaveDraft = gatewayMode.calls ?? 0;
    await page.locator("[data-knowledge-ai-save-new]").click();
    await expect.poll(() => listNotesCount(server, jar, ws.id)).toBe(initialNotesCount + 1);
    expect(gatewayMode.calls).toBe(callsBeforeSaveDraft);

    // 6. UX-201: AI rule draft loads paused & publish disabled; New rule unblocks; Preview enables Publish.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=automation`);
    await expect(page.locator("[data-auto-ai-draft-box]")).toBeVisible();
    await page.locator("[data-auto-ai-prompt]").fill("When a task is created, update status");
    await page.locator("[data-auto-ai-generate]").click();
    await expect(page.locator("[data-auto-ai-draft-notice]")).toBeVisible();
    await expect(page.locator('[data-testid="automation-btn-publish"]')).toBeDisabled();

    const prePublishRules = await api<{ rules: Array<{ rule: string }> }>(
      server.baseURL,
      `/api/v1/projects/${project.id}/automation/studio`,
      { method: "POST", jar, json: { op: "options" } },
    );
    expect(prePublishRules.status).toBe(200);
    expect(prePublishRules.data.rules).toHaveLength(0);

    await page.locator('[data-testid="automation-btn-preview"]').click();
    await expect(page.locator('[data-testid="automation-btn-publish"]')).toBeEnabled();
    await page.locator('[data-testid="automation-btn-publish"]').click();
    await expect.poll(async () => {
      const r = await api<{ rules: Array<{ rule: string }> }>(
        server.baseURL,
        `/api/v1/projects/${project.id}/automation/studio`,
        { method: "POST", jar, json: { op: "options" } },
      );
      return r.data.rules.length;
    }).toBe(1);

    // 7. UX-202: Evidence task opens task pane; Apply keeps evidence & never auto-publishes.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=overview`);
    await page.locator("[data-overview-new-update]").click();
    await expect(page.locator("[data-overview-ai-draft-btn]")).toBeVisible();
    await page.locator("[data-overview-ai-draft-btn]").click();
    await expect(page.locator("[data-overview-ai-draft-preview]")).toContainText(
      "AI Task Alpha progressed smoothly",
    );
    await page.locator(`[data-overview-ai-evidence-task="${task.id}"]`).click();
    await expect(page.locator("[data-task-pane]")).toBeVisible();
    await expect(page.locator("[data-task-pane]")).toContainText(task.id);
    await expect(page.locator("[data-task-pane-title]")).toHaveValue("AI Task Alpha");
    await page.locator("[data-task-pane-close], [data-task-pane] button[aria-label='Close']").first().click();

    await page.locator("[data-overview-ai-draft-apply]").click();
    await expect(page.locator("[data-overview-update-progress]")).toHaveValue(
      /AI Task Alpha progressed smoothly/,
    );
    await expect(page.locator("[data-overview-update-concerns]")).toHaveValue(
      /Final E2E sign-off pending/,
    );
    await expect(page.locator("[data-overview-update-next]")).toHaveValue(
      /Complete review and publish/,
    );
    await expect(page.locator(`[data-overview-ai-evidence-task="${task.id}"]`)).toBeVisible();

    const planningRes = await api<{ published: unknown[] }>(
      server.baseURL,
      `/api/v1/projects/${project.id}/planning`,
      { jar },
    );
    expect(planningRes.status).toBe(200);
    expect(planningRes.data.published).toHaveLength(0);

    // 8. Verify execution logs recorded in Settings -> AI Gateway with localized attributes.
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=settings`);
    await page.locator('[data-settings-category="ai"]').click();
    await expect(page.locator("[data-ai-executions-list]")).toBeVisible();
    for (const purpose of [
      "task_summary",
      "note_draft",
      "search_assist",
      "automation_rule_draft",
    ]) {
      await expect(
        page.locator(`[data-ai-execution-purpose="${purpose}"][data-ai-execution-outcome="succeeded"]`).first(),
      ).toBeVisible();
    }

    expect(errors).toEqual([]);
  } finally {
    await server.close();
  }
});

test("Phase 27: Viewer read-only AI access and error handling across surfaces", async ({
  page,
}) => {
  const mode: MockGatewayMode = { failMode: "none" };
  const server = await startE2EServer({ llmGateway: createMockLlmGateway(mode) });
  const errors = attachErrorCollectors(page);

  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "AI Roles WS", "ai-roles");
    const project = await createProject(server, adminJar, ws.id, "Roles Project");
    const task = await createTask(server, adminJar, project.id, {
      title: "Viewer Task",
      description: "Read-only summary verification",
    });

    // Enable AI as admin first.
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await enableAiInSettings(page, server, ws.id, project.id);

    // Validation error in Settings preserves unsaved edit.
    await page.locator("[data-ai-timeout-ms]").fill("50");
    await page.locator("[data-ai-settings-save]").click();
    await expect(page.locator("[data-ai-settings-error]")).toBeVisible();
    await expect(page.locator("[data-ai-timeout-ms]")).toHaveValue("50");

    // 422 invalidRuleDraft error in Automation Studio renders alert cleanly.
    mode.failMode = "invalid_rule";
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=automation`);
    await page.locator("[data-auto-ai-prompt]").fill("Invalid rule test");
    await page.locator("[data-auto-ai-generate]").click();
    await expect(page.locator("[data-auto-ai-error]")).toBeVisible();

    // Provider outage error in Task Pane AI Summary recovers loading state cleanly.
    mode.failMode = "provider_error";
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`);
    await page.locator(`[data-inline-edit-title="${task.id}"]`).click();
    await page.locator("[data-task-pane-ai-summarize]").click();
    await page.locator("[data-task-pane-ai-generate]").click();
    await expect(page.locator("[data-task-pane-ai-error]")).toBeVisible();
    await expect(page.locator("[data-task-pane-ai-generate]")).toBeEnabled();

    // Viewer can read AI availability and generate task summary (saveAsNewNote=false -> no 403!).
    mode.failMode = "none";
    const viewerEmail = "ai-viewer@example.test";
    await inviteUser(server, adminJar, ws.id, viewerEmail, "viewer");
    const viewerContext = await page.context().browser()!.newContext();
    const viewerPage = await viewerContext.newPage();
    const viewerErrors = attachErrorCollectors(viewerPage);
    try {
      await loginPage(viewerPage, server.baseURL, viewerEmail, USER_PASSWORD);
      await viewerPage.goto(
        `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=settings`,
      );
      await viewerPage.locator('[data-settings-category="ai"]').click();
      await expect(viewerPage.locator("[data-ai-availability-readonly]")).toBeVisible();
      await expect(viewerPage.locator("[data-ai-settings-form]")).toHaveCount(0);

      await viewerPage.goto(
        `${server.baseURL}/?workspace=${ws.id}&project=${project.id}&view=list`,
      );
      await viewerPage.locator(`[data-inline-edit-title="${task.id}"]`).click();
      await expect(viewerPage.locator("[data-task-pane-ai-summarize]")).toBeVisible();
      await viewerPage.locator("[data-task-pane-ai-summarize]").click();
      await viewerPage.locator("[data-task-pane-ai-generate]").click();
      await expect(viewerPage.locator("[data-task-pane-ai-summary-text]")).toContainText(
        "AI Task Alpha is on track",
      );
      await expect(viewerPage.locator("[data-task-pane-ai-save-note]")).toHaveCount(0);
      expect(viewerErrors).toEqual([]);
    } finally {
      await viewerContext.close();
    }

    expect(errors).toEqual([]);
  } finally {
    await server.close();
  }
});

test("AI gateway checks the provider before saving and protects assigned keys", async ({ page }) => {
  const server = await startE2EServer({ llmGateway: createMockLlmGateway() });
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Provider UI", "provider-ui");
    const project = await createProject(server, jar, ws.id, "Project");
    await loginPage(page, server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=settings");
    await page.locator('[data-settings-category="ai"]').click();
    const card = page.locator('[data-provider="openai"]');
    const worker = page.locator("#prood-cloud-route-worker");
    await expect(worker.locator('option[value="openai"]')).toBeDisabled();
    await page.locator("#prood-cloud-openai").fill("test-provider-9876");
    await card.locator("button").first().click();
    await expect(card).toContainText("9876");
    await expect(card).not.toContainText("test-provider");
    await expect(card).toContainText("ms");
    await page.locator("[data-ai-enabled-toggle]").check();
    await worker.selectOption("openai");
    await page.locator("[data-ai-settings-save]").click();
    await expect(card.locator("[data-remove]")).toBeDisabled();
    await expect(card.locator('input[type="password"]')).toHaveValue("");
    await expect(card).toContainText("gpt-6-luna");
    await card.locator(".prood-ai-actions button").first().click();
    await expect(card.locator(".prood-ai-actions button").first()).toBeEnabled();
    await expect(worker).toHaveValue("openai");
    const go = page.locator('[data-provider="opencode_go"]');
    await go.locator('input[type="password"]').fill("test-go-1234");
    await go.locator("button").first().click();
    await expect(go).toContainText("1234");
    for (const [provider, id] of [
      ["openai", "gpt-6.2-sol"],
      ["opencode_go", "glm-5.3-flash"],
    ] as const) {
      const select = page.locator(`[data-cloud-model="${provider}"]`);
      await expect(select.locator("option")).toHaveCount(2);
      await select.selectOption(id);
      const save = page.locator(`[data-save-model="${provider}"]`);
      await save.click();
      await expect(worker.locator(`option[value="${provider}"]`)).toContainText(id);
    }
    await page.reload();
    await page.locator('[data-settings-category="ai"]').click();
    await expect(card.locator("select")).toHaveValue("gpt-6.2-sol");
    await expect(go.locator("select")).toHaveValue("glm-5.3-flash");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => card.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    await server.close();
  }
});
