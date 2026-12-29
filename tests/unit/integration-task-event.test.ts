import { expect, it } from "vitest";
import { integrationTaskEvent, integrationTaskState, type EventId, type TaskPublicId } from "@prood/domain";

const time = new Date("2027-01-10T01:23:45Z");
const id = ("evt_" + "1".repeat(26)) as EventId;
const task = { id: ("tsk_" + "2".repeat(26)) as TaskPublicId, version: 1, completedAt: null,
  deletedAt: null, triageState: "pending", title: "Private", assigneeId: "Private" } as const;

it("uses the v1 read classification and suppresses edits within a category", () => {
  const edited = { ...task, version: 2, title: "Updated", comment: "Private" };
  expect(integrationTaskEvent(task, edited, id, time)).toBeNull();
  expect(integrationTaskEvent(task, { ...edited, triageState: "snoozed" }, id, time)).toBeNull();
  expect(integrationTaskState({ ...edited, triageState: "accepted" })).toBe("open");
  const done = { ...edited, completedAt: time.toISOString() };
  expect(integrationTaskState(done)).toBe("done");
  expect(integrationTaskState({ ...done, triageState: "declined" })).toBe("declined");
  expect(integrationTaskState({ ...done, deletedAt: time.toISOString() })).toBe("removed");
  expect(integrationTaskEvent(task, done, id, time)).toStrictEqual({
    specversion: "1.0", id, source: "/prood", type: "prood.task.state_changed.v1",
    subject: "task/" + task.id, time: time.toISOString(), datacontenttype: "application/json", data: { version: 2 },
  });
});

it("rejects mismatched identity and stale versions", () => {
  expect(() => integrationTaskEvent(task, task, id, time)).toThrow(RangeError);
  expect(() => integrationTaskEvent(task, { ...task, version: 2, id: ("tsk_" + "3".repeat(26)) as TaskPublicId }, id, time)).toThrow(RangeError);
});
