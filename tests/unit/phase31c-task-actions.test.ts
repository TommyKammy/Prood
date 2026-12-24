import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectId, TaskPublicId } from "@prood/domain";
import { calendarShortcuts } from "../../apps/web/src/task-pane/quick-fields.js";
import { CommentDrafts } from "../../apps/web/src/workspace/comment-drafts.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("task detail quick actions", () => {
  it("uses the workspace date even on a Monday or a year boundary", () => {
    expect(calendarShortcuts("2024-12-30")).toEqual({
      today: "2024-12-30", tomorrow: "2024-12-31", monday: "2025-01-06",
    });
    expect(calendarShortcuts("2025-08-31").monday).toBe("2025-09-01");
    expect(calendarShortcuts("2024-02-28").tomorrow).toBe("2024-02-29");
  });

  const task = "t1" as TaskPublicId;
  const project = "p1" as ProjectId;
  it("isolates comments by actor, workspace, project and task, and expires them after 24 hours", () => {
    vi.useFakeTimers();
    const storage = {
      getItem(key: string) { return Reflect.get(this, key) ?? null; },
      setItem(key: string, value: string) { Reflect.set(this, key, value); },
      removeItem(key: string) { Reflect.deleteProperty(this, key); },
    };
    vi.stubGlobal("sessionStorage", storage);
    const drafts = new CommentDrafts();
    expect(drafts.save("u1:w1", task, project, "mine")).toBe(true);
    expect(drafts.save("u2:w1", task, project, "other")).toBe(true);
    const reloaded = new CommentDrafts();
    expect(reloaded.hasDraftsForUser("u1")).toBe(true);
    expect(reloaded.hasDraftsForUser("u")).toBe(false);
    expect(reloaded.restore("u1:w1", task, project)).toBe("mine");
    expect(reloaded.restore("u1:w2", task, project)).toBeUndefined();
    expect(reloaded.restore("u1:w1", "t2" as TaskPublicId, project)).toBeUndefined();
    expect(reloaded.restore("u2:w1", task, project)).toBe("other");
    reloaded.clear("u2:w1", new Set());
    expect(reloaded.hasDraftsForUser("u2")).toBe(false);
    expect(reloaded.restore("u2:w1", task, project)).toBeUndefined();
    expect(reloaded.restore("u1:w1", task, project)).toBe("mine");
    // Restoring the composer dispatches input, but is not a new edit.
    vi.advanceTimersByTime(23 * 3600000);
    const text = reloaded.restore("u1:w1", task, project)!;
    reloaded.save("u1:w1", task, project, text);
    vi.advanceTimersByTime(3600000);
    expect(reloaded.hasDraftsForUser("u1")).toBe(false);
    expect(reloaded.restore("u1:w1", task, project)).toBeUndefined();
    expect(Object.keys(storage).some(key => key.startsWith("prood:"))).toBe(false);
  });

  it("retains drafts only in memory when storage fails and erases on project change or logout", () => {
    vi.stubGlobal("sessionStorage", { setItem: () => { throw new Error("storage blocked"); } });
    const drafts = new CommentDrafts();
    expect(drafts.save("u:w", task, project, "draft")).toBe(false);
    expect(drafts.hasDraftsForUser("u")).toBe(true);
    expect(drafts.restore("u:w", task, project)).toBe("draft");
    expect(drafts.restore("u:w", task, "p2" as ProjectId)).toBeUndefined();
    expect(drafts.restore("u:w", task, project)).toBeUndefined();
    drafts.save("u:w", task, project, "draft");
    drafts.clear();
    expect(drafts.restore("u:w", task, project)).toBeUndefined();
  });
});
