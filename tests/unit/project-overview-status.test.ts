import { afterEach, expect, it, vi } from "vitest";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import { createI18n } from "@prood/web/i18n";
import { enMessages } from "../../apps/web/src/i18n/en.js";
import { StatusDraft } from "../../apps/web/src/project-overview/drafts.js";
import { createStatusAi } from "../../apps/web/src/project-overview/status-ai.js";
import { createStatusComposer } from "../../apps/web/src/project-overview/status-composer.js";

const { request, tasks, generate } = vi.hoisted(() => ({
  request: vi.fn(), tasks: vi.fn(), generate: vi.fn(),
}));
vi.mock("../../apps/web/src/api.js", () => ({ apiRequest: request, listProjectTasks: tasks }));
vi.mock("../../apps/web/src/ai-api.js", () => ({ generateAiNoteDraft: generate }));
afterEach(() => vi.resetAllMocks());

function setup() {
  const draft = new StatusDraft();
  const render = vi.fn();
  const refresh = vi.fn();
  const composer = createStatusComposer({
    draft, projectId: "prj_test" as ProjectId, overview: () => null,
    t: key => key, render, refresh, resetOverviewAiDraft: vi.fn(),
  });
  return { composer, draft, render, refresh };
}

it("reloads the revision and highlights after conflict without replacing local text", async () => {
  const { composer, draft } = setup();
  draft.progress = "local";
  request.mockResolvedValueOnce({ ok: false, status: 409 });
  await composer.submitStatusUpdate("draft");
  expect(draft.conflict).toBe(true);
  const highlights = [{ taskId: "tsk_test", section: "progress" }];
  request.mockResolvedValueOnce({ ok: true, data: { editor: {
    reportRevision: 4, draft: { progress: "remote", highlights },
  } } });
  await composer.reloadStatus();
  expect(draft).toMatchObject({ progress: "local", revision: 4, highlights, conflict: false });
});

it("retains edits made while publishing and refreshes once", async () => {
  const { composer, draft, refresh } = setup();
  draft.open = true;
  draft.progress = "submitted";
  request.mockResolvedValue({ ok: true, data: { editor: { reportRevision: 2 } } });
  const pending = composer.submitStatusUpdate("publish");
  draft.progress = "newer";
  await composer.submitStatusUpdate("publish");
  await pending;
  expect(request).toHaveBeenCalledTimes(1);
  expect(draft).toMatchObject({ open: true, progress: "newer", revision: 2, saving: false });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("ignores an editor response after switching project", async () => {
  const { composer, draft, render } = setup();
  request.mockResolvedValue({ ok: true, data: { editor: { reportRevision: 9 } } });
  const pending = composer.openStatusComposer();
  composer.destroy();
  render.mockClear();
  await pending;
  expect(draft.revision).toBe(0);
  expect(render).not.toHaveBeenCalled();
});

it("drops a cancelled AI proposal even if the feature is re-enabled before it returns", async () => {
  const draft = new StatusDraft();
  let enabled = true;
  const ai = createStatusAi({
    draft, render: vi.fn(), enabled: () => enabled, t: key => key,
    project: () => ({ id: "prj_test" as ProjectId, name: "Test" }),
    workspaceId: "wks_test" as WorkspaceId,
    i18n: () => createI18n({ locale: "en", catalogs: { en: enMessages } }),
  });
  tasks.mockResolvedValue({ ok: true, data: { tasks: [] } });
  generate.mockImplementation(async () => {
    enabled = false;
    ai.resetOverviewAiDraft();
    enabled = true;
    return { ok: true, data: { proposal: { content: { body: "stale" } } } };
  });
  await ai.runOverviewAiDraft({ risks: [], milestones: [] });
  expect(generate).toHaveBeenCalledOnce();
  expect(draft).toMatchObject({ aiDraftBody: "", aiDraftLoading: false });
});
