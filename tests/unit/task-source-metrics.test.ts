import { expect, test } from "vitest";
import type { TaskDto } from "@prood/contracts";
import { byApp } from "../../apps/web/src/portfolio-sources.js";

test("app metrics deduplicate links, exclude retired tasks and use a rolling 30-day window", () => {
  const now = Date.parse("2026-05-31T12:00:00Z");
  const tag = {appId: "crm", appName: "CRM"};
  const task = (triageState: string, completedAt: string | null = null) => ({
    sourceTags: [tag, {...tag, purpose: "second"}], triageState, completedAt, dueOn: "2026-05-30",
  } as unknown as TaskDto);
  const open = task("accepted");
  const pending = task("pending");
  const recent = task("none", "2026-05-01T12:00:01Z");
  const tasks = [open, pending, recent, task("declined"), task("merged"),
    task("none", "2026-05-01T12:00:00Z"), task("none", "2026-06-01T12:00:00Z")];
  expect(byApp(tasks, "2026-05-31", now)).toEqual([{
    name: "CRM", active: [open], pending: [pending], overdue: [open, pending], done: [recent],
  }]);
});
