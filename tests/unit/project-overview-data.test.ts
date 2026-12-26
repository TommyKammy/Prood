import { afterEach, expect, it, vi } from "vitest";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import { createOverviewData } from "../../apps/web/src/project-overview/data.js";
import { createDrafts } from "../../apps/web/src/project-overview/drafts.js";

const { request, update } = vi.hoisted(() => ({ request: vi.fn(), update: vi.fn() }));
vi.mock("../../apps/web/src/api.js", () => ({ apiRequest: request, updateProject: update }));
vi.mock("../../apps/web/src/task-api.js", () => ({
  loadProjectMembersSnapshotCached: async () => null,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

function response(revision: number) {
  return { ok: true, data: { overview: {
    revision, projectVersion: revision, description: "v" + revision,
    canManage: true, dates: {}, resources: [], goals: [], successCriteria: [],
  } } };
}

async function setup() {
  const draft = createDrafts(1);
  const render = vi.fn();
  const onProjectUpdated = vi.fn();
  const data = createOverviewData({
    projectId: "prj_test" as ProjectId, workspaceId: "wks_test" as WorkspaceId,
    draft, t: key => key, render, onProjectUpdated,
  });
  request.mockResolvedValueOnce(response(1)).mockResolvedValue({ ok: true, data: { notes: [] } });
  await data.fetchOverview();
  return { data, draft, render, onProjectUpdated };
}

it("keeps the saved revision when an earlier refresh finishes late", async () => {
  const { data, draft } = await setup();
  let finish!: () => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(response(1)); }));
  const refresh = data.fetchOverview(true);
  request.mockResolvedValueOnce(response(2));
  expect(await data.saveOverviewContent({ goals: [] })).toBe(true);
  finish();
  await refresh;
  expect(data.overview?.revision).toBe(2);
  expect(draft.description.baseVersion).toBe(2);
});

it("ignores a pending project write and cancels note searches on disposal", async () => {
  vi.useFakeTimers();
  const { data, draft, render, onProjectUpdated } = await setup();
  draft.description.text = "submitted";
  update.mockResolvedValue({ ok: true, data: { project: { version: 2, description: "submitted" } } });
  const write = data.saveDescription();
  data.searchNotes("term");
  data.destroy();
  render.mockClear();
  request.mockClear();
  await write;
  await vi.runAllTimersAsync();
  expect(request).not.toHaveBeenCalled();
  expect(onProjectUpdated).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
});

it("keeps the current note results when a previous query resolves last", async () => {
  vi.useFakeTimers();
  const { data } = await setup();
  let finish!: () => void;
  request.mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ ok: true, data: { notes: [{ id: "old" }] } });
  }));
  data.searchNotes("old");
  await vi.runAllTimersAsync();
  request.mockResolvedValueOnce({ ok: true, data: { notes: [{ id: "new" }] } });
  data.searchNotes("new");
  await vi.runAllTimersAsync();
  finish();
  await vi.runAllTimersAsync();
  expect(data.snapshot().availableNotes).toEqual([{ id: "new" }]);
});
