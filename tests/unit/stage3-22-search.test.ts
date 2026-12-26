import { afterEach, describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
import type {
  ProjectDto,
  WorkspaceSearchItemDto,
  WorkspaceSearchMatchField,
} from "@prood/contracts";
import {
  compareWorkspaceSearchItems,
} from "@prood/application";
import {
  generateEntityId,
  normalizeSearchText,
  type ProjectId,
  type WorkspaceId,
} from "@prood/domain";

const apiMocks = vi.hoisted(() => ({
  apiRequest: vi.fn(async (_url: string): Promise<unknown> => ({ ok: true, data: { fields: [] } })),
  searchWorkspace: vi.fn(),
  searchTasks: vi.fn(),
}));

vi.mock("../../apps/web/src/api.js", () => ({
  apiRequest: apiMocks.apiRequest,
  searchWorkspace: apiMocks.searchWorkspace,
  searchTasks: apiMocks.searchTasks,
}));

import {
  viewsEnMessages,
  viewsJaMessages,
  type I18nInstance,
} from "@prood/web";
import { SearchPaletteController } from "@prood/web";

const workspaceId = generateEntityId(
  "wks",
  1_795_000_000_000,
  new Uint8Array(10).fill(1),
) as WorkspaceId;
const projectId = generateEntityId(
  "prj",
  1_795_000_000_100,
  new Uint8Array(10).fill(2),
) as ProjectId;

function fakeI18n(): I18nInstance {
  return {
    t: (key: string) => key,
    getLocale: () => "ja",
    setLocale: () => undefined,
    subscribe: () => () => undefined,
  } as unknown as I18nInstance;
}

function item(
  overrides: Partial<WorkspaceSearchItemDto> &
    Pick<WorkspaceSearchItemDto, "id" | "entityType" | "matchField">,
): WorkspaceSearchItemDto {
  return {
    projectId,
    title: "Result",
    snippet: "",
    updatedAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

function setWebGlobals(win: Window): void {
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", win.document);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("HTMLInputElement", win.HTMLInputElement);
  vi.stubGlobal("HTMLButtonElement", win.HTMLButtonElement);
  vi.stubGlobal("HTMLDialogElement", win.HTMLDialogElement);
  vi.stubGlobal("Element", win.Element);
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("Stage 3 PR 22 NFKC normalization and deterministic ranking", () => {
  it("normalizes compatibility characters, width, and case deterministically", () => {
    expect(normalizeSearchText("ＡＢＣ１２３")).toBe("abc123");
    expect(normalizeSearchText("㍿")).toBe("株式会社");
    expect(normalizeSearchText("ＦＴＳ５")).toBe("fts5");
    expect(normalizeSearchText("İstanbul")).toBe("i̇stanbul");
    expect(normalizeSearchText("既に正規化")).toBe("既に正規化");
  });

  it("orders exact id > exact key > title exact > prefix > title > body with stable tie-breakers", () => {
    const fields: WorkspaceSearchMatchField[] = [
      "body_match",
      "title_match",
      "title_prefix",
      "title_exact",
      "exact_key",
      "exact_id",
    ];
    const ranked = fields.map((matchField, index) =>
      item({
        id: `tsk_${String(index).padStart(26, "0")}`,
        entityType: "task",
        matchField,
        updatedAt: "2026-12-03T00:00:00.000Z",
        title: matchField,
      }),
    );
    const sorted = [...ranked].sort(compareWorkspaceSearchItems);
    expect(sorted.map((entry) => entry.matchField)).toEqual([
      "exact_id",
      "exact_key",
      "title_exact",
      "title_prefix",
      "title_match",
      "body_match",
    ]);
  });

  it("breaks equal-rank ties by updatedAt DESC, task before note, then id DESC", () => {
    const base = {
      entityType: "task" as const,
      matchField: "title_match" as const,
      title: "Same",
      snippet: "",
    };
    const a = item({
      ...base,
      id: "tsk_00000000000000000000000001",
      updatedAt: "2026-12-03T00:00:00.000Z",
    });
    const b = item({
      ...base,
      id: "tsk_00000000000000000000000002",
      updatedAt: "2026-12-03T00:00:00.000Z",
    });
    const newer = item({
      ...base,
      id: "tsk_00000000000000000000000003",
      updatedAt: "2026-12-03T00:00:01.000Z",
    });
    const note = item({
      ...base,
      entityType: "note",
      id: "not_00000000000000000000000099",
      updatedAt: "2026-12-03T00:00:01.000Z",
    });
    const sorted = [a, note, b, newer].sort(compareWorkspaceSearchItems);
    expect(sorted.map((entry) => entry.id)).toEqual([
      newer.id,
      note.id,
      b.id,
      a.id,
    ]);
  });
});

describe("Stage 3 PR 22 cross-entity search palette", () => {
  it("renders task and note results, filters by entity type, enforces the IME guard, and dispatches note selection", async () => {
    const win = new Window({ url: "http://127.0.0.1:3000/" });
    setWebGlobals(win);
    const doc = win.document as unknown as Document;

    const taskItem = item({
      id: "tsk_00000000000000000000000001",
      entityType: "task",
      matchField: "exact_key",
      title: "Alpha Task",
      issueKey: "PRD-1",
    });
    const noteItem = item({
      id: "not_00000000000000000000000001",
      entityType: "note",
      matchField: "title_match",
      title: "日本語ノート",
      projectId: null,
    });

    apiMocks.searchWorkspace.mockResolvedValue({
      ok: true,
      data: {
        contractVersion: 1,
        query: "日本語",
        items: [taskItem, noteItem],
      },
    });

    const project: ProjectDto = {
      id: projectId,
      workspaceId,
      name: "Core",
      description: "",
      visibility: "workspace",
      kind: "general",
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
      myRole: "admin",
      devSettings: null,
      statuses: [],
    } as unknown as ProjectDto;

    const selected: WorkspaceSearchItemDto[] = [];
    const palette = new SearchPaletteController({
      getContext: () => ({
        workspaceId,
        activeProjectId: projectId,
        projects: [project],
        i18n: fakeI18n(),
      }),
      onSelectItem: (entry) => selected.push(entry),
    });
    doc.body.appendChild(palette.element as unknown as Node);
    palette.open();

    const input = doc.querySelector<HTMLInputElement>("[data-search-input]")!;
    input.value = "日本語";
    input.dispatchEvent(new win.Event("input") as unknown as Event);
    await vi.waitFor(() => {
      expect(apiMocks.searchWorkspace).toHaveBeenCalled();
      expect(
        doc.querySelectorAll("[data-search-result-id]").length,
      ).toBe(2);
    });

    const taskResult = doc.querySelector(
      `[data-search-result-id="${taskItem.id}"]`,
    )!;
    const noteResult = doc.querySelector(
      `[data-search-result-id="${noteItem.id}"]`,
    )!;
    expect(taskResult.getAttribute("data-match-kind")).toBe("exact_key");
    expect(taskResult.getAttribute("data-entity-type")).toBe("task");
    expect(noteResult.getAttribute("data-entity-type")).toBe("note");

    // Filtering to notes re-queries with `types=note`.
    apiMocks.searchWorkspace.mockResolvedValueOnce({
      ok: true,
      data: { contractVersion: 1, query: "日本語", items: [noteItem] },
    });
    doc
      .querySelector<HTMLButtonElement>('[data-search-type="note"]')!
      .dispatchEvent(new win.Event("click") as unknown as Event);
    await vi.waitFor(() => {
      expect(apiMocks.searchWorkspace).toHaveBeenCalledWith(
        workspaceId,
        expect.objectContaining({ types: ["note"] }),
      );
      expect(doc.querySelectorAll("[data-search-result-id]").length).toBe(1);
    });

    // IME composition confirmation must not select the highlighted note.
    const imeEnter = new win.KeyboardEvent("keydown", {
      key: "Enter",
      cancelable: true,
    });
    Object.defineProperty(imeEnter, "isComposing", { value: true });
    input.dispatchEvent(imeEnter as unknown as Event);
    expect(selected).toHaveLength(0);

    // Real Enter (or clicking the select button) opens the note.
    doc
      .querySelector<HTMLButtonElement>(
        `[data-search-select="${noteItem.id}"]`,
      )!
      .dispatchEvent(new win.Event("click") as unknown as Event);
    expect(selected).toHaveLength(1);
    expect(selected[0]?.entityType).toBe("note");
    expect(selected[0]?.id).toBe(noteItem.id);

    palette.destroy();
  });

  it("keeps English and Japanese view catalogs key-for-key identical", () => {
    const enKeys = Object.keys(viewsEnMessages).sort();
    const jaKeys = Object.keys(viewsJaMessages).sort();
    expect(jaKeys).toEqual(enKeys);
    for (const key of [
      "search.match.exact_id",
      "search.match.exact_key",
      "search.match.title_exact",
      "search.match.title_prefix",
      "search.match.title_match",
      "search.match.body_match",
      "search.filter.all",
      "search.filter.task",
      "search.filter.note",
      "search.entity.task",
      "search.entity.note",
    ]) {
      expect(enKeys).toContain(key);
      expect(jaKeys).toContain(key);
    }
  });
});

describe("Search field loading", () => {
  const fields = { ok: true, data: { fields: [
    { id: "field-a", name: "Priority", fieldType: "text", options: [] },
  ] } };

  function setup() {
    setWebGlobals(new Window({ url: "http://localhost/" }));
    const palette = new SearchPaletteController({
      getContext: () => ({ workspaceId, activeProjectId: projectId, projects: [], i18n: fakeI18n() }),
      onSelectItem: vi.fn(),
    });
    document.body.append(palette.element);
    palette.open();
    const add = () => palette.element.querySelector<HTMLButtonElement>('[data-testid="search-cf-add"]')!;
    return { palette, add };
  }

  it("keeps saved clauses in the request while field definitions are unavailable", async () => {
    const clause = { libraryFieldId: "field-a", operator: "contains", value: "urgent" };
    const saved = { name: "Priority", filter: "task", query: "", project: "",
      assignee: "", due: "", completion: "", cfFilters: [clause] };
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify([saved]) });
    apiMocks.searchWorkspace.mockResolvedValueOnce({ ok: true, data: { items: [] } });
    const { palette } = setup();
    palette.element.querySelector<HTMLButtonElement>("[data-search-saved]")!.click();
    expect(apiMocks.searchWorkspace).toHaveBeenCalledWith(workspaceId,
      expect.objectContaining({ cfFilters: [clause], types: ["task"] }));
    await vi.waitFor(() => expect(palette.element.querySelector("[data-search-cf-field]")?.textContent)
      .toContain("search.cf.unavailable"));
    palette.destroy();
  });

  it("does not restore field choices from a request that finished after reset", async () => {
    let release!: () => void;
    apiMocks.apiRequest.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(fields);
    }));
    const { palette, add } = setup();
    palette.reset();
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    palette.open();
    expect(add().disabled).toBe(true);
    palette.destroy();
  });

  it("clears stale choices immediately on reopen while the next request is pending", async () => {
    apiMocks.apiRequest.mockResolvedValueOnce(fields);
    const { palette, add } = setup();
    await vi.waitFor(() => expect(add().disabled).toBe(false));
    palette.close();
    palette.open();
    expect(add().disabled).toBe(true);
    palette.destroy();
  });
});

describe("Search pagination and request lifetime", () => {
  const first = item({ id: "tsk_first", entityType: "task", matchField: "title_match" });
  const second = item({ id: "tsk_second", entityType: "task", matchField: "title_match" });
  function setupSearch() {
    setWebGlobals(new Window({ url: "http://localhost/" }));
    const context = { workspaceId, activeProjectId: projectId, projects: [], userId: "a", i18n: fakeI18n() };
    const palette = new SearchPaletteController({ getContext: () => context, onSelectItem: vi.fn() });
    document.body.append(palette.element);
    palette.open();
    const input = palette.element.querySelector<HTMLInputElement>("[data-search-input]")!;
    input.value = "alpha";
    const more = palette.element.querySelector<HTMLButtonElement>("[data-search-more]")!;
    const ids = () => Array.from(palette.element.querySelectorAll<HTMLElement>("[data-search-result-id]"),
      node => node.dataset.searchResultId);
    return { palette, context, input, more, ids };
  }

  it("keeps prior results after a temporary failure and retries the same page without duplicates", async () => {
    const { palette, more, ids } = setupSearch();
    apiMocks.searchWorkspace
      .mockResolvedValueOnce({ ok: true, data: { items: [first], nextOffset: 20 } })
      .mockResolvedValueOnce({ ok: false, status: 503, messageKey: "error.generic" })
      .mockResolvedValueOnce({ ok: true, data: { items: [first, second, second] } });
    await palette.executeSearch();
    more.click();
    await Promise.resolve();
    expect(ids()).toEqual([first.id]);
    expect(more.hidden).toBe(false);
    more.click();
    await Promise.resolve();
    expect(ids()).toEqual([first.id, second.id]);
    expect(more.hidden).toBe(true);
    expect(apiMocks.searchWorkspace.mock.calls.map(([, request]) => request.offset)).toEqual([0, 20, 20]);
    palette.destroy();
  });

  it("ignores an older page after a newer query completes", async () => {
    const { palette, input, more, ids } = setupSearch();
    let release!: () => void;
    const delayed = new Promise(resolve => {
      release = () => resolve({ ok: true, data: { items: [first], nextOffset: 120 } });
    });
    apiMocks.searchWorkspace
      .mockResolvedValueOnce({ ok: true, data: { items: [first], nextOffset: 20 } })
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce({ ok: true, data: { items: [second] } });
    await palette.executeSearch();
    more.click();
    input.value = "beta";
    await palette.executeSearch();
    release();
    await delayed;
    expect(ids()).toEqual([second.id]);
    expect(more.hidden).toBe(true);
    palette.destroy();
  });

  it("cancels a pending legacy task search on close", async () => {
    const { palette, ids } = setupSearch();
    let release!: () => void;
    apiMocks.searchWorkspace.mockResolvedValueOnce({ ok: false, status: 405, messageKey: "error.generic" });
    apiMocks.searchTasks.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ ok: true, data: { items: [
        { task: { id: first.id, title: first.title }, matchKind: "title_match" },
      ] } });
    }));
    const pending = palette.executeSearch();
    await Promise.resolve();
    expect(apiMocks.searchTasks).toHaveBeenCalledOnce();
    palette.close();
    release();
    await pending;
    expect(ids()).toEqual([]);
    palette.destroy();
  });

  it("does not send a debounced query under a new identity", async () => {
    const { palette, context, input } = setupSearch();
    vi.useFakeTimers();
    input.dispatchEvent(new Event("input"));
    context.userId = "b";
    await vi.advanceTimersByTimeAsync(200);
    expect(apiMocks.searchWorkspace).not.toHaveBeenCalled();
    palette.destroy();
  });

  it("clears the previous page when access is denied", async () => {
    const { palette, more, ids } = setupSearch();
    apiMocks.searchWorkspace
      .mockResolvedValueOnce({ ok: true, data: { items: [first], nextOffset: 20 } })
      .mockResolvedValueOnce({ ok: false, status: 403, messageKey: "error.generic" });
    await palette.executeSearch();
    more.click();
    await Promise.resolve();
    expect(ids()).toEqual([]);
    expect(more.hidden).toBe(true);
    palette.destroy();
  });

  it("ignores a pending response for a previous user of the same workspace", async () => {
    const { palette, context, ids } = setupSearch();
    apiMocks.searchWorkspace.mockResolvedValueOnce({ ok: true, data: { items: [first] } });
    const pending = palette.executeSearch();
    context.userId = "b";
    await pending;
    expect(ids()).toEqual([]);
    palette.destroy();
  });
});

describe("Search result keyboard and focus handling", () => {
  async function openResults() {
    setWebGlobals(new Window({ url: "http://localhost/" }));
    const selected = vi.fn();
    const restore = vi.fn();
    const palette = new SearchPaletteController({
      getContext: () => ({ workspaceId, activeProjectId: projectId, projects: [], i18n: fakeI18n() }),
      onSelectItem: selected,
    });
    document.body.append(palette.element);
    palette.open(restore);
    const input = palette.element.querySelector<HTMLInputElement>("[data-search-input]")!;
    const items = (["tsk_one", "tsk_two"] as const).map(id => item({ id, entityType: "task", matchField: "title_match" }));
    input.value = "alpha";
    apiMocks.searchWorkspace.mockResolvedValueOnce({ ok: true, data: { items } });
    await palette.executeSearch();
    const press = (key: string, composing = false) => {
      const event = new KeyboardEvent("keydown", { key, cancelable: true });
      if (composing) Object.defineProperty(event, "isComposing", { value: true });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    };
    return { palette, input, items, restore, selected, press };
  }

  it("wraps selection without replacing rows, closing actions or moving input focus", async () => {
    const { palette, input, press, selected, items } = await openResults();
    const rows = palette.element.querySelectorAll("[data-search-result-id]");
    const menu = rows[0]!.querySelector("details")!;
    menu.open = true;
    expect(press("ArrowUp")).toBe(true);
    expect(rows[1]!.classList.contains("is-active")).toBe(true);
    expect(menu.isConnected && menu.open).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(press("ArrowDown")).toBe(true);
    expect(rows[0]!.classList.contains("is-active")).toBe(true);
    expect(press("Enter")).toBe(true);
    expect(selected).toHaveBeenCalledWith(items[0]);
    palette.destroy();
  });

  it("leaves IME keys alone and restores the original opener once on Escape", async () => {
    const { palette, press, selected, restore } = await openResults();
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "Escape"]) expect(press(key, true)).toBe(false);
    expect(selected).not.toHaveBeenCalled();
    expect(palette.element.open).toBe(true);
    expect(press("Escape")).toBe(true);
    palette.element.dispatchEvent(new Event("close"));
    expect(restore).toHaveBeenCalledOnce();
    palette.destroy();
  });

  it("restores focus without a native close event when dialog APIs are missing", async () => {
    const { palette, restore } = await openResults();
    Object.defineProperty(palette.element, "close", { value: undefined });
    palette.close();
    expect(restore).toHaveBeenCalledOnce();
    palette.destroy();
  });
});
