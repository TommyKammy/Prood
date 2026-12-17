import { describe, expect, it } from "vitest";
import { PROJECT_TAB_KEYS, resolveProjectTabs } from "@prood/domain";
import { moveTab, toggleTab } from "../../apps/web/src/tab-controls.js";

describe("project tab layouts", () => {
  const saved = { id: "saved", isDefault: true };
  it("honors legacy saved defaults and appends new tabs without changing a personal order", () => {
    const initial = resolveProjectTabs([saved]);
    expect(initial.defaultKey).toBe(saved.id);
    const personal = moveTab(initial, saved.id, "board", false);
    expect(personal.order.slice(0, 3)).toEqual(["list", saved.id, "board"]);
    const updated = resolveProjectTabs([saved, { id: "new", isDefault: false }], personal);
    expect(updated.order).toEqual([...personal.order, "new"]);
    expect(initial.order).toEqual([...PROJECT_TAB_KEYS, saved.id]);
  });

  it("inherits built-in and saved defaults without changing a pinned list", () => {
    const base = resolveProjectTabs([{ ...saved, isDefault: false }]);
    for (const defaultKey of ["board", saved.id]) {
      const shared = { ...base, defaultKey };
      expect(resolveProjectTabs([saved], base, shared).defaultKey).toBe(defaultKey);
      expect(resolveProjectTabs([saved], { ...base, defaultKey: "list" }, shared).defaultKey).toBe("list");
      expect(resolveProjectTabs([saved], { ...base, hidden: [defaultKey] }, shared).defaultKey).toBeNull();
    }
  });

  it("recovers a visible list if the only displayed saved tab disappears", () => {
    const layout = { ...resolveProjectTabs([saved]), hidden: [...PROJECT_TAB_KEYS] };
    const recovered = resolveProjectTabs([], layout);
    expect(recovered.order).toEqual(PROJECT_TAB_KEYS);
    expect(recovered.hidden).toEqual(PROJECT_TAB_KEYS.slice(1));
    expect(recovered.defaultKey).toBeNull();
    expect(toggleTab(recovered, "list")).toBe(recovered);
  });

  it("hiding the default selects the first visible tab and keeps hidden positions", () => {
    const initial = resolveProjectTabs([saved]);
    const reordered = moveTab(initial, "list", "board", true);
    const next = toggleTab(reordered, saved.id);
    expect(next.defaultKey).toBe("board");
    expect(toggleTab(next, saved.id).order).toEqual(reordered.order);
    expect(moveTab(next, "list", "board", true)).toBe(next);
  });
});
