// These are reviewed links to specific tests, never inferred from a status code.
const modes = ["off", "shadow", "dual"];
const due = "contracts/i1a-u01-due-change-http";
const work = "enforces viewer denial, private-project isolation";
const mcp = "executes work, knowledge, custom-field, profile/OOO flows";
export const contracts = [
  ["GET /api/v1/tasks/:taskRef", "contracts/work-items-outbox", work, ["task.read.denied"]],
  ["POST /api/v1/projects/:projectId/tasks", "contracts/work-items-outbox", work, ["task.create.denied", "task.created"]],
  ["GET /api/v1/projects/:projectId/tasks", "contracts/work-items-outbox", work, ["auth.failed"]],
  ["GET /api/v1/admin/accesskit/status", "contracts/stage5b-37-accesskit", "restricts GET /api/v1/admin/accesskit/status to active instance admins", []],
  ["MCP create_task", "contracts/mcp-sdk-parity", mcp, ["task.create.denied", "task.created"]],
  ["MCP get_project", "contracts/mcp-sdk-parity", mcp, []],
  ["GET /api/v1/projects/:projectId/clone-preview", "contracts/mcp-sdk-parity", mcp, []],
  ["GET /api/v1/projects/:projectId/template-preview", "contracts/mcp-sdk-parity", mcp, []],
  ["MCP find_similar_tasks", "contracts/mcp-sdk-parity", mcp, []],
  ["MCP list_project_cycles", "contracts/mcp-sdk-parity", mcp, []],
  ["MCP whoami", "contracts/mcp-oauth", "rejects wrong-audience, expired, and insufficient-scope tokens", []],
  ["ALL /mcp", "contracts/mcp-oauth", "enforces consent denial and rejects revoked sessions", []],
  ["Worker due_soon", "contracts/phase28a-followers-inbox", "runs worker due_soon sweep idempotently", []],
  ["Worker recovery_export", "unit/worker-retention-sse", "signals failed exports, staleness", []],
  ["Worker outbox", "unit/worker-retention-sse", "refreshes expiring outbox batch leases", []],
  ["Worker automation", "unit/worker-retention-sse", "releases a transient automation failure", []],
  ["Worker email", "contracts/stage4-25-email-notifications", "suppresses pre-send when member is removed", []],
  ["Worker schedule", "contracts/stage4-24-schedules", "recovers safely from misfire", []],
  ["Worker approval_expiry", "contracts/p1-01-draflow-conformance", "publishes realtime events + hub notifications", []],
  ["CLI restore finalize", "contracts/stage2-13a-worker-retention-sse", "runs restore finalize with exit code 0", []],
  ["CLI admin mcp-control", "contracts/mcp-oauth", "completes OAuth discovery, consent, listTools", []],
  ["POST /api/v1/tasks/:taskRef/due-change-requests", due, "rejects a viewer's due change", ["dueChange.request.denied", "dueChange.requested"], { modes }],
  ["POST /api/v1/approval-requests/:requestId/answer", due, "distinguishes task visibility from approval authority", ["approval.answer.denied", "approval.decision.committed"], { modes }],
  ["POST /api/v1/due-change-requests/:operationId/withdraw", due, "allows only the requester to withdraw", ["dueChange.withdraw.denied", "operation.canceled"], { modes }],
  ["PATCH /api/v1/tasks/:taskRef", due, "requires write access to rename a task", ["task.update.denied", "task.updated"], { modes }],
  ["DELETE /api/v1/tasks/:taskRef", due, "checks viewer refusal and member success for %s", ["task.delete.denied", "task.deleted"], { modes, parameter: "delete" }],
  ["PUT /api/v1/projects/:projectId/views/settings", due, "checks viewer refusal and member success for %s", ["project.view_tab.write.denied", "project.view_tab.reordered"], { modes, parameter: "share" }],
  ["GET /api/v1/tasks/:taskRef/due-change-requests", due, "enforces authentication, tenant isolation, and role checks", ["dueChange.read.denied"]],
  ["GET /api/v1/workspaces/:workspaceId/events", "contracts/stage2-13a-worker-retention-sse", "caches SSE session revalidation", []],
  ["Worker retention", "unit/worker-retention-sse", "schedules retention only when enabled", []],
  ["CLI admin status-field-role", "contracts/phase33d2-maintenance", "audits CLI decisions and rolls back", ["maintenance.statusFieldRole.denied", "maintenance.statusFieldRole.succeeded"]],
];
