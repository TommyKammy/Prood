// These are reviewed links to specific tests, never inferred from a status code.
const due = "contracts/i1a-u01-due-change-http";
export const contracts = [
  ["POST /api/v1/tasks/:taskRef/due-change-requests", due, "rejects a viewer's due change", ["dueChange.request.denied", "dueChange.requested"]],
  ["POST /api/v1/approval-requests/:requestId/answer", due, "distinguishes task visibility from approval authority", ["approval.answer.denied", "approval.decision.committed"]],
  ["POST /api/v1/due-change-requests/:operationId/withdraw", due, "allows only the requester to withdraw", ["dueChange.withdraw.denied", "operation.canceled"]],
  ["PATCH /api/v1/tasks/:taskRef", due, "requires write access to rename a task", ["task.update.denied", "task.updated"]],
  ["DELETE /api/v1/tasks/:taskRef", due, "checks viewer refusal and member success for %s", ["task.delete.denied", "task.deleted"]],
  ["PUT /api/v1/projects/:projectId/views/settings", due, "checks viewer refusal and member success for %s", ["project.view_tab.write.denied", "project.view_tab.reordered"]],
  ["GET /api/v1/tasks/:taskRef/due-change-requests", due, "enforces authentication, tenant isolation, and role checks", ["dueChange.read.denied"]],
  ["GET /api/v1/workspaces/:workspaceId/events", "contracts/stage2-13a-worker-retention-sse", "caches SSE session revalidation", []],
  ["Worker retention", "unit/worker-retention-sse", "schedules retention only when enabled", []],
  ["CLI admin status-field-role", "contracts/phase33d2-maintenance", "audits CLI decisions and rolls back", ["maintenance.statusFieldRole.denied", "maintenance.statusFieldRole.succeeded"]],
];
