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
