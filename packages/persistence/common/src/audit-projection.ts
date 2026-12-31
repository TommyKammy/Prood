import { PUBLIC_ENTITY_PREFIXES, isValidEntityId, isAuditableAiModel } from "@prood/domain";

const idFields = new Set([
  "sourceTaskId", "targetTaskId", "sourceProjectId", "targetProjectId", "workspaceId", "projectId", "taskId", "actorUserId", "targetUserId", "userId",
  "recipientUserId", "assigneeId", "approverUserId", "principalId", "memberId",
  "fromUserId", "toUserId", "onBehalfOfUserId", "requesterUserId", "ownerId",
  "requestId", "operationId", "approvalId", "snapshotId", "delegationId", "receiptRef",
  "commentId", "noteId", "messageId", "replyId", "attachmentId", "sectionId", "statusId",
  "portfolioId", "fieldId", "previousFieldId", "ruleId", "eventId", "targetId", "targetIds", "taskIds", "userIds", "projectIds",
]);
const versions = new Set([
  "reassignedTaskCount", "schemaVersion", "version", "taskVersion", "expectedVersion", "previousVersion",
  "newVersion", "recordVersion", "policyRevision", "revision", "resourceVersion",
]);
const fields = new Set([
  "insertBeforeTaskId", "beforeTaskId", "afterTaskId",
  "apiKey", "baseUrl", "model", "enabled", "triageMergedIntoTaskId", "title", "description", "body", "name", "email", "statusId", "sectionId", "parentTaskId",
  "startOn", "dueOn", "assigneeId", "priority", "progress", "taskKind", "completedAt",
  "isCompleted", "completed", "customFields", "workLog", "statusRole", "estimateMinutes", "sortOrder", "projectId",
]);
const reasons = new Set([
  "BREAK_GLASS_INVALID_CREDENTIALS", "BREAK_GLASS_IDENTITY_MISMATCH",
  "BREAK_GLASS_USER_DISABLED", "BREAK_GLASS_RATE_LIMITED",
  "MANDATORY_DENY", "FORBIDDEN", "INSTANCE_ADMIN_TARGET", "IDENTITY_CONFLICT",
  "OIDC_INVALID_STATE", "EMAIL_VERIFICATION_REQUIRED", "OIDC_NONCE_MISMATCH",
  "LOCAL_SIGNUP_DISABLED_IN_ENTERPRISE", "LOCAL_SIGNIN_DISABLED_IN_ENTERPRISE",
  "LOCAL_OAUTH_DISABLED_IN_ENTERPRISE", "BREAK_GLASS_DISABLED", "BREAK_GLASS_NOT_ALLOWLISTED",
  "BREAK_GLASS_REQUIRES_INSTANCE_ADMIN", "BREAK_GLASS_AUTHENTICATED", "ACCESSKIT_DUAL_DENY",
]);
const routes = new Set([
  "/mcp", "/api/v1/bootstrap/admin", "/api/v1/invitations/accept", "/api/v1/auth/password-reset/complete",
]);
function entity(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const prefix = value.split("_", 1)[0];
  return PUBLIC_ENTITY_PREFIXES.some(p => p === prefix && isValidEntityId(p, value));
}

export function auditTarget(value: string | null, type?: string): string | null {
  if (type === "rule.definition.published" && value && /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}@[1-9][0-9]{0,14}$/.test(value)) return value;
  return value !== null && (routes.has(value) || entity(value)) ? value : null;
}

// A positive list of both names and values. Never traverse a document or copy
// a caller-controlled field name, object, URL, error message or display label.
export function auditProjection(input: unknown, eventType = ""): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return result;
  const changed = new Set<string>();
  for (const [key, value] of Object.entries(input)) {
    if (eventType === "business_app.operation.succeeded" && key === "replayed" && typeof value === "boolean")
      result.replayed = value;
    else if ((eventType === "business_app.access.allowed" || eventType === "business_app.access.denied"
      || eventType === "business_app.operation.succeeded" || eventType === "business_app.operation.denied"
      || eventType === "task.created" || eventType === "task.source.resolved" || eventType === "task.source.deleted")
      && key === "actorAppId" && typeof value === "string" && isValidEntityId("app", value)) result.actorAppId = value;
    else if (eventType === "mcp.control.changed" && key === "enabled" && typeof value === "boolean") result.enabled = value;
    else if (eventType.startsWith("mcp.") && key === "clientId" && typeof value === "string" &&
      /^[A-Za-z0-9_.:-]{1,128}$/.test(value)) result.clientId = value;
    else if (eventType === "mcp.disclosure.authorized" && key === "resultCount" &&
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0) result.resultCount = value;
    else if (eventType === "mcp.disclosure.authorized" && key === "filters" && Array.isArray(value)) {
      result.filters = value.filter(item => ["workspaceId", "projectId", "projectRef", "taskRef", "query", "q",
        "status", "assigneeId", "includeArchived", "kind", "limit", "cursor", "filters", "userId"].includes(item));
    }
    else if (key === "apiKeyChanged" && typeof value === "boolean") result.apiKeyChanged = value;
    else if (idFields.has(key)) {
      if (entity(value)) result[key] = value;
      else if (Array.isArray(value) && key.endsWith("Ids")) result[key] = value.filter(entity);
    } else if (versions.has(key) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      result[key] = value;
    } else if (key === "changes" || key === "changedFields" || key === "fields") {
      const names = Array.isArray(value) ? value : value && typeof value === "object" ? Object.keys(value) : [];
      for (const name of names) if (typeof name === "string" && fields.has(name)) changed.add(name);
    } else if (typeof value === "string") {
      if (eventType.startsWith("automation.")) {
        if ((key === "rule" || key === "run") && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)) result[key] = value;
        if (key === "delegate" && isValidEntityId("usr", value)) result.delegate = value;
      }
      if (key === "executionId" && isValidEntityId("air", value) &&
          ["ai.execution.dispatch_authorized", "ai.execution.completed", "ai.execution.failed", "ai.execution.denied"].includes(eventType)) {
        result.executionId = value;
      }
      if (eventType === "ai.execution.dispatch_authorized") {
        if (key === "destinationOrigin" && /^https?:\/\/[a-zA-Z0-9.:[\]-]+$/.test(value)) {
          try { if (new URL(value).origin === value) result.destinationOrigin = value; } catch { /* omit */ }
        }
        if (key === "requestedModel" && isAuditableAiModel(value)) result.requestedModel = value;
      }
      if (eventType.startsWith("ai.execution.")) {
        if (key === "purpose" && ["task_summary", "note_draft", "search_assist", "automation_rule_draft"].includes(value)) result.purpose = value;
        if (key === "resultNoteId" && isValidEntityId("not", value)) result.resultNoteId = value;
        // Provider responses can contain arbitrary text. Keep only known model names.
        if (key === "model" && /^gpt-(?:4o|4\.1|5)(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/.test(value)) result.model = value;
      }
      if (key === "path" && routes.has(value)) result.path = value;
      if ((key === "reasonCode" || key === "accessKitReasonCode" || key === "detail") &&
          (reasons.has(value) || /^HTTP_[1-5][0-9]{2}$/.test(value))) result[key] = value;
    }
  }
  if (changed.size) result.changedFields = [...changed].sort();
  return result;
}
