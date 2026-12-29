// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDto, TaskDto } from "@prood/contracts";
import {
  extractMarkdownImageUrls,
  MarkdownImageScanLimitError,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createAutomationStudioView } from "../../packages/features/automation/browser/studio-view.js";
import { normalizeTildeFencesForEditor } from "@prood/feature-knowledge/browser/markdown-editor";
import { renderMarkdownToElement } from "../../apps/web/src/markdown-render.js";
import {
  TaskPaneSyncController,
  type TaskPaneSyncHost,
} from "../../apps/web/src/task-pane/sync-controller.js";
import { initialTaskPaneState } from "../../apps/web/src/task-pane/state.js";

function makeProject(): ProjectDto {
  return {
    id: "prj_00000000000000000000000001" as ProjectId,
    workspaceId: "wks_00000000000000000000000001" as WorkspaceId,
    name: "Hardening Project",
    description: "",
    kind: "general",
    visibility: "workspace",
    myRole: "editor",
    statuses: [
      {
        id: "sts_00000000000000000000000001" as StatusId,
        name: "To Do",
        category: "todo",
        position: 0,
      },
    ],
    sections: [
      {
        id: "sec_00000000000000000000000001" as SectionId,
        name: "General",
        position: 0,
      },
    ],
    archivedAt: null,
    deletedAt: null,
    version: 1,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
  } as unknown as ProjectDto;
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_00000000000000000000000001" as TaskPublicId,
    workspaceId: "wks_00000000000000000000000001" as WorkspaceId,
    projectId: "prj_00000000000000000000000001" as ProjectId,
    effectiveProjectId: "prj_00000000000000000000000001" as ProjectId,
    sectionId: "sec_00000000000000000000000001" as SectionId,
    statusId: "sts_00000000000000000000000001" as StatusId,
    title: "Initial task",
    description: "",
    assigneeId: null,
    parentTaskId: null,
    sortOrder: "a0",
    version: 1,
    customFields: {},
    completedAt: null,
    deletedAt: null,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  } as unknown as TaskDto;
}

function makeSyncHost(overrides: Partial<TaskPaneSyncHost> = {}) {
  const project = makeProject();
  const taskId = "tsk_00000000000000000000000001" as TaskPublicId;
  const host: TaskPaneSyncHost = {
    opts: {
      taskId,
      project,
      canWrite: true,
      i18n: {} as never,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
    } as never,
    t: (key) => key,
    getProject: () => project,
    setProject: () => {},
    getAvailableProjects: () => [project],
    canWrite: () => true,
    isDestroyed: () => false,
    isDraftDirty: () => false,
    isActivelyEditing: () => false,
    setDraftDirty: () => {},
    setNotice: () => {},
    setError: vi.fn(),
    getEditSeq: () => 0,
    renderForm: vi.fn(),
    renderError: vi.fn(),
    renderBanners: vi.fn(),
    disableForm: vi.fn(),
    nextMembershipSeq: () => 1,
    isCurrentMembershipSeq: () => true,
    updateMemberships: () => {},
    setMemberships: () => {},
    updateSources: () => {},
    resetMemberships: () => {},
    onProjectChanged: () => {},
    onWriteRevoked: () => {},
    onAuthContextChanged: () => {},
    onRefreshAllSections: () => {},
    onRefreshCustomFields: async () => {},
    onReconcileCustomFields: () => {},
    onRefreshRecurrence: () => {},
    onRefreshDependencies: () => {},
    onRefreshDevFlow: () => {},
    onRefreshCycles: () => {},
    onRefreshApprovals: () => {},
    onRefreshDueChange: () => {},
    onRefreshFollowers: () => {},
    onRefreshReactions: () => {},
    onRefreshComments: () => {},
    onRefreshSubtasks: () => {},
    onApplySubtasksFromList: () => {},
    hasDeps: () => false,
    mentionsDepTask: () => false,
    hasSubtask: () => false,
    ...overrides,
  };
  return host;
}

describe("Hardening PR-1: Unit regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("H1: extractMarkdownImageUrls resists nested ![-\\]( DoS payloads in linear time", () => {
    const hostile = "![".repeat(3000) + "\\](".repeat(3000) + "]".repeat(3000);
    const t0 = performance.now();
    expect(extractMarkdownImageUrls(hostile)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(150);

    const hostileWithParen = `${hostile})`;
    const t0b = performance.now();
    expect(() => extractMarkdownImageUrls(hostileWithParen)).toThrow(
      MarkdownImageScanLimitError,
    );
    expect(performance.now() - t0b).toBeLessThan(150);

    const ticks = `![ ${"`".repeat(4000)}`;
    const t1 = performance.now();
    expect(extractMarkdownImageUrls(ticks)).toEqual([]);
    expect(performance.now() - t1).toBeLessThan(150);

    // Still extracts valid images and escaped-bracket bypass URLs accurately.
    expect(
      extractMarkdownImageUrls(
        "![ok](/api/v1/attachments/att_1) and ![a\\](https://evil.example/esc.png)",
      ),
    ).toEqual(["/api/v1/attachments/att_1", "https://evil.example/esc.png"]);
  });

  it("L-3: unclosed ![ in prose does not scan into later fenced code blocks", () => {
    const md = "unclosed ![ in prose\n\n```\nfoo\\](https://evil.example/code.png)\n```";
    expect(extractMarkdownImageUrls(md)).toEqual([]);
    expect(
      extractMarkdownImageUrls("![a\\](https://evil.example/esc.png)"),
    ).toEqual(["https://evil.example/esc.png"]);
  });

  it("H-1: caps Markdown table columns and total rendered cells", () => {
    const wide = `|${"a|".repeat(500)}\n|${"-|".repeat(500)}\n${"|\n".repeat(1000)}`;
    const t0 = performance.now();
    const wideEl = renderMarkdownToElement(wide);
    expect(performance.now() - t0).toBeLessThan(150);
    expect(wideEl.querySelectorAll("td").length).toBeLessThanOrEqual(5000);

    const tall = `|${"a|".repeat(50)}\n|${"-|".repeat(50)}\n${"|\n".repeat(300)}`;
    const t1 = performance.now();
    const tallEl = renderMarkdownToElement(tall);
    expect(performance.now() - t1).toBeLessThan(150);
    expect(tallEl.querySelectorAll("td").length).toBeLessThanOrEqual(5000);
  });

  it("M-1: every /api/v1/attachments/<id> image emitted by renderer is extracted by validator", () => {
    const OTHER = "/api/v1/attachments/att_00000000000000000000000002";
    const VALID = "/api/v1/attachments/att_00000000000000000000000001";
    const cases = [
      `\`\`\` a\`b\ncode\n\`\`\`\n![x](${OTHER})`,
      `foo\\\n\`\`\`\ncode\n\`\`\`\n![x](${OTHER})`,
      `![a \`](${OTHER}) \``,
      `![a](${VALID} "x) ![x](${OTHER})")`,
      `![o\n![x](${OTHER})\n](${VALID})`,
      `\`\u2028![x](${OTHER})\u2028\``,
    ];
    for (const md of cases) {
      const extracted = new Set(extractMarkdownImageUrls(md));
      const rendered = Array.from(
        renderMarkdownToElement(md).querySelectorAll("img"),
      )
        .map((img) => img.getAttribute("src"))
        .filter((src): src is string => Boolean(src));
      for (const src of rendered) {
        expect(extracted.has(src), `Mismatch for input: ${JSON.stringify(md)}`).toBe(
          true,
        );
      }
    }
  });

  it("H2 & M2: renderMarkdownToElement stays fast, avoids stack overflow, and forbids nested links", () => {
    const payloads = [
      `# ${"a ".repeat(5000)}#`,
      "[".repeat(5000),
      "(".repeat(5000),
      `text ${"*".repeat(5000)}`,
      `text ${"`".repeat(4000)}`,
    ];
    for (const payload of payloads) {
      const t0 = performance.now();
      const el = renderMarkdownToElement(payload);
      expect(el).toBeTruthy();
      expect(performance.now() - t0).toBeLessThan(200);
    }

    const deeplyNestedLinks =
      "[".repeat(200) + "x" + "](https://example.com)".repeat(200);
    const rendered = renderMarkdownToElement(deeplyNestedLinks);
    expect(rendered.querySelectorAll("a a")).toHaveLength(0);

    // ATX headings with closing hashes and horizontal rules still parse properly.
    const h = renderMarkdownToElement("## Hello World ###\n\n---\n\n[outer [inner](https://b.example)](https://a.example)");
    expect(h.querySelector("h4")?.textContent).toBe("Hello World");
    expect(h.querySelector("hr")).not.toBeNull();
    expect(h.querySelectorAll("a a")).toHaveLength(0);
  });

  it("M1: normalizeTildeFencesForEditor handles deep blockquote prefixes linearly", () => {
    const hostile = `${"> ".repeat(50)}~~~`;
    const t0 = performance.now();
    const out = normalizeTildeFencesForEditor(hostile);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(out).toContain("```");

    const normal = "~~~ts\nconst x = 1;\n~~~";
    expect(normalizeTildeFencesForEditor(normal)).toBe("```ts\nconst x = 1;\n```");
  });

  it("M4: task.removed locks the TaskPane sync controller and disables the form", () => {
    const host = makeSyncHost();
    const sync = new TaskPaneSyncController(host);
    sync.state = initialTaskPaneState(makeTask());

    sync.handleRealtimeEvent({
      cursor: 2,
      eventType: "task.removed",
      taskId: host.opts.taskId,
      projectId: host.getProject().id,
      workspaceId: host.getProject().workspaceId,
      occurredAt: "2026-12-23T00:01:00.000Z",
    } as never);

    expect(sync.removed).toBe(true);
    expect(sync.isLocked()).toBe(true);
    expect(host.setError).toHaveBeenCalledWith("error.notFound");
    expect(host.disableForm).toHaveBeenCalledTimes(1);

    // Subsequent updates cannot unlock or re-render the locked pane.
    sync.reconcileTask(makeTask({ version: 3 }));
    expect(host.renderForm).not.toHaveBeenCalled();
  });

  it("M5: clean SSE updates defer renderForm while actively editing or composing", () => {
    let editing = true;
    const host = makeSyncHost({
      isDraftDirty: () => false,
      isActivelyEditing: () => editing,
    });
    const sync = new TaskPaneSyncController(host);
    sync.state = initialTaskPaneState(makeTask({ version: 1 }));

    const remoteV2 = makeTask({
      version: 2,
      title: "Remote update",
      updatedAt: "2026-12-23T00:02:00.000Z",
    });

    sync.handleRealtimeEvent({
      cursor: 2,
      eventType: "task.updated",
      taskId: remoteV2.id,
      projectId: remoteV2.effectiveProjectId,
      workspaceId: remoteV2.workspaceId,
      task: remoteV2,
      occurredAt: "2026-12-23T00:02:00.000Z",
    } as never);

    expect(host.renderForm).not.toHaveBeenCalled();
    expect(sync.remoteUpdate).toBe(true);
    expect(host.renderBanners).toHaveBeenCalled();

    // Direct reconcileTask while editing also defers clobbering the editor.
    sync.reconcileTask(
      makeTask({
        version: 3,
        title: "Remote v3",
        updatedAt: "2026-12-23T00:03:00.000Z",
      }),
    );
    expect(host.renderForm).not.toHaveBeenCalled();

    // Once editing ends (e.g. discard tears down rich editor) and draft is clean,
    // applyReconciledTask applies the newer remote snapshot and calls renderForm.
    editing = false;
    const remoteV4 = makeTask({
      version: 4,
      title: "Remote v4",
      updatedAt: "2026-12-23T00:04:00.000Z",
    });
    expect(sync.applyReconciledTask(remoteV4)).toBe(false);
    expect(sync.state.task.version).toBe(4);
    expect(sync.remoteUpdate).toBe(false);
    expect(host.renderForm).toHaveBeenCalledTimes(1);
  });

  it("Phase 27: AI-drafted automation rule keeps Publish disabled without sample task simulation", async () => {
    const projectId = "prj_00000000000000000000000001";
    const workspaceId = "wks_00000000000000000000000001";
    const statusId = "sts_00000000000000000000000001";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes("/automation/studio")) {
        if (body.op === "options") {
          return new Response(
            JSON.stringify({
              projectId,
              manage: true,
              statuses: [{ id: statusId, name: "Done", category: "done", position: 0 }],
              members: [{ id: "usr_1" as UserId, displayName: "Admin", email: "a@example.com" }],
              customFields: [],
              rules: [],
              tasks: [],
              draflowCapabilities: {
                canUseHttp: false,
                canUseCompound: true,
                supportedTriggers: ["task.created"],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.op === "preview") {
          return new Response(
            JSON.stringify({
              draflow: { review: { digest: "abc", changes: [] } },
              workflow: {},
              conflicts: [],
              draflowCapabilities: { canUseHttp: false, canUseCompound: true },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (url.includes("/ai/automation-rule-draft")) {
        return new Response(
          JSON.stringify({
            proposal: {
              title: "AI Rule No Tasks",
              content: {
                name: "AI Rule No Tasks",
                definition: {
                  when: "task.created",
                  action: { field: "statusId", value: statusId },
                },
              },
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    vi.stubGlobal("fetch", fetchMock);

    const view = createAutomationStudioView({
      projectId,
      workspaceId,
      aiRuleDraftEnabled: true,
      currentUserId: "usr_1",
      t: (key: string) => key,
    });
    document.body.append(view.element);

    // Wait for options load (0 sample tasks).
    await vi.waitFor(() => {
      expect(view.element.querySelector("[data-auto-ai-prompt]")).not.toBeNull();
    });

    const promptInput = view.element.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      "[data-auto-ai-prompt]",
    )!;
    promptInput.value = "When a task is created, mark done";
    promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    view.element.querySelector<HTMLButtonElement>("[data-auto-ai-generate]")!.click();

    await vi.waitFor(() => {
      expect(view.element.querySelector("[data-auto-ai-draft-notice]")).not.toBeNull();
    });

    const publishBtn = view.element.querySelector<HTMLButtonElement>(
      '[data-testid="automation-btn-publish"]',
    )!;
    expect(publishBtn.disabled).toBe(true);

    // Trigger Preview with 0 sample tasks (simulationResult remains null).
    view.element.querySelector<HTMLButtonElement>('[data-testid="automation-btn-preview"]')!.click();

    await vi.waitFor(() => {
      expect(view.element.textContent).toContain("ai.automation.simulationRequired");
    });
    expect(
      view.element.querySelector<HTMLButtonElement>('[data-testid="automation-btn-publish"]')!
        .disabled,
    ).toBe(true);

    view.destroy();
  });
});
