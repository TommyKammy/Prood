import { expect, it } from "vitest";
import { auditProjection, auditTarget } from "../../packages/persistence/common/src/audit-projection.js";

it("retains identifiers, version and known changed field names without copying their values", () => {
  const userId = "usr_01j00000000000000000000000";
  const marker = "private@example.org";
  const payload = {
    userId, taskVersion: 4, changes: { description: marker, title: marker, [marker]: true },
    projectId: marker, path: "/api/" + marker, detail: marker, ipAddress: "192.0.2.1",
    taskIds: [marker], userIds: [userId, marker], fields: [{ name: marker }], token: marker,
  };
  const safe = auditProjection(payload);
  expect(safe).toEqual({ userId, taskVersion: 4, changedFields: ["description", "title"], userIds: [userId], taskIds: [] });
  expect(auditProjection(safe)).toEqual(safe);
  expect(auditTarget(marker)).toBeNull();
  expect(auditTarget(userId)).toBe(userId);
});

it("limits Retraced correlation fields to the corresponding event family and validated values", () => {
  const delegate = "usr_01j00000000000000000000000";
  const resultNoteId = "not_01j00000000000000000000000";
  const automation = { rule: "rule-triage", run: "run-01", delegate };
  const ai = { purpose: "task_summary", model: "gpt-4o-mini", resultNoteId };
  const payload = { ...automation, ...ai, detail: "private@example.org" };
  expect(auditProjection(payload, "automation.applied")).toEqual(automation);
  expect(auditProjection(payload, "ai.execution.completed")).toEqual(ai);
  expect(auditProjection(payload, "task.updated")).toEqual({});
  expect(auditProjection({
    rule: "private@example.org", run: "https://host.invalid/", delegate: "name",
  }, "automation.applied")).toEqual({});
  expect(auditProjection({
    model: "gpt-4o-mini?token=private", purpose: "private", resultNoteId: delegate,
  }, "ai.execution.completed")).toEqual({});
  expect(auditProjection({ path: "/mcp", detail: "token=private" }, "auth.failed")).toEqual({ path: "/mcp" });
  expect(auditProjection({ path: "/mcp?token=private" }, "auth.failed")).toEqual({});
});

it("retains valid execution IDs only on dispatch and terminal execution events", () => {
  const executionId = "air_01j00000000000000000000000";
  for (const step of ["dispatch_authorized", "completed", "failed", "denied"]) {
    const event = "ai.execution." + step;
    expect(auditProjection({ executionId, prompt: "private" }, event)).toEqual({ executionId });
    expect(auditProjection({ executionId: "private" }, event)).toEqual({});
  }
  expect(auditProjection({ executionId }, "ai.execution.other")).toEqual({});
});
