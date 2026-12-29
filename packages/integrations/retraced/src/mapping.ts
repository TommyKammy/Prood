import { businessAppAuditActorId, type OutboxEventRecord } from "@prood/application";

export const SYSTEM_ENTRY_AUDIT_GROUP_ID = "sys:entry";

export type AuditScopeKind = "project" | "workspace" | "system_entry";

export interface AuditScope {
  kind: AuditScopeKind;
  groupId: string;
}

export interface ResolvedAuditScope extends AuditScope {
  workspaceId: string | null;
  projectId: string | null;
}

export type RetracedCrud = "c" | "r" | "u" | "d";

export interface RetracedAuditActor {
  id: string;
  name: string;
  fields: Record<string, string>;
}

export interface RetracedAuditTarget {
  id: string;
  type: string;
  name: string;
}

export interface RetracedAuditGroup {
  id: string;
  name: string;
}

/**
 * Strict subset of Retraced v1.13.1
 * `POST /publisher/v1/project/:projectId/event` accepted by
 * `createEventRequestSchema` (Joi).
 */
export interface RetracedCreateEventInput {
  action: string;
  crud: RetracedCrud;
  created: string;
  external_id: string;
  group: RetracedAuditGroup;
  is_failure: boolean;
  is_anonymous: boolean;
  actor?: RetracedAuditActor;
  target?: RetracedAuditTarget;
  fields: Record<string, string>;
}

export function formatWorkspaceAuditGroupId(
  workspaceId: string,
): string {
  return `ws:${workspaceId}`;
}

export function formatProjectAuditGroupId(
  workspaceId: string,
  projectId: string,
): string {
  return `ws:${workspaceId}:prj:${projectId}`;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Resolves the audit group while preserving the immutable `payload_json`
 * snapshot as the authoritative source. `outbox_events.project_id` is
 * `ON DELETE SET NULL`, so using the FK column first could silently move a
 * deleted private project's events into the workspace-wide group.
 */
export function resolveAuditScopeWithIds(
  event: OutboxEventRecord,
): ResolvedAuditScope {
  const payload = readRecord(event.payload);
  const workspaceId =
    nonEmptyString(payload.workspaceId) ?? nonEmptyString(event.workspaceId);
  const projectId =
    nonEmptyString(payload.projectId) ?? nonEmptyString(event.projectId);

  if (!workspaceId) {
    return {
      kind: "system_entry",
      groupId: SYSTEM_ENTRY_AUDIT_GROUP_ID,
      workspaceId: null,
      projectId: null,
    };
  }
  if (!projectId) {
    return {
      kind: "workspace",
      groupId: formatWorkspaceAuditGroupId(workspaceId),
      workspaceId,
      projectId: null,
    };
  }
  return {
    kind: "project",
    groupId: formatProjectAuditGroupId(workspaceId, projectId),
    workspaceId,
    projectId,
  };
}

export function resolveAuditScope(event: OutboxEventRecord): AuditScope {
  const { kind, groupId } = resolveAuditScopeWithIds(event);
  return { kind, groupId };
}

const READ_ACTION_TOKENS = new Set([
  "read",
  "list",
  "search",
  "lookup",
  "view",
  "authenticate",
  "subscribe",
  "download",
  "downloaded",
]);

const CREATE_ACTION_TOKENS = new Set([
  "create",
  "created",
  "copy",
  "add",
  "added",
  "issue",
  "issued",
  "accept",
  "accepted",
  "bootstrap",
  "register",
  "upload",
  "uploaded",
]);

const DELETE_ACTION_TOKENS = new Set([
  "delete",
  "deleted",
  "remove",
  "removed",
  "revoke",
  "revoked",
  "purge",
  "destroy",
]);

function crudFromTokens(value: string): RetracedCrud | null {
  const tokens = value
    .toLowerCase()
    .split(/[.:_\-/\s]+/)
    .filter(Boolean);
  if (tokens.some((token) => DELETE_ACTION_TOKENS.has(token))) {
    return "d";
  }
  if (tokens.some((token) => CREATE_ACTION_TOKENS.has(token))) {
    return "c";
  }
  if (tokens.some((token) => READ_ACTION_TOKENS.has(token))) {
    return "r";
  }
  return null;
}

/**
 * Deterministic CRUD classification. The explicit `action` wins, then the
 * event type fallback keeps denied attempts aligned with their intent
 * (for example `task.delete.denied` -> `d`, `task.read.denied` -> `r`).
 */
export function resolveRetracedCrud(event: OutboxEventRecord): RetracedCrud {
  return (
    crudFromTokens(event.action) ??
    crudFromTokens(event.eventType) ??
    "u"
  );
}

const AUTH_SCHEME_PATTERN =
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_PATTERN =
  /(authorization|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token)\s*[:=]\s*[^\s,;]+/gi;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/g;
const MAX_FIELD_VALUE_LENGTH = 1024;

function redactSecrets(value: string): string {
  // Redact two-token auth schemes (e.g. `Authorization: Bearer <secret>`)
  // before generic key/value replacement; otherwise `SECRET_PATTERN` would
  // consume only `Authorization: Bearer` and leave `<secret>` unredacted.
  return value
    .replace(/(?:pas|pat)_[0-9a-f]{64}/gi, "[redacted]")
    .replace(AUTH_SCHEME_PATTERN, "$1 [redacted]")
    .replace(SECRET_PATTERN, "$1=[redacted]");
}

function sanitizeAuditString(value: string): string | undefined {
  const normalized = redactSecrets(
    value.replace(CONTROL_CHAR_PATTERN, " ").trim(),
  );
  if (!normalized) {
    return undefined;
  }
  return normalized.length > MAX_FIELD_VALUE_LENGTH
    ? `${normalized.slice(0, MAX_FIELD_VALUE_LENGTH)}...`
    : normalized;
}

function toSafeString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return sanitizeAuditString(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function assignIfPresent(
  fields: Record<string, string>,
  key: string,
  value: unknown,
): void {
  const text = toSafeString(value);
  if (text !== undefined) {
    fields[key] = text;
  }
}

const AUTOMATION_FIELD_MAPPINGS = [
  ["automation.rule", "rule"],
  ["automation.run", "run"],
  ["automation.revision", "revision"],
  ["automation.delegate", "delegate"],
  ["automation.origin", "origin"],
  ["automation.cause", "cause"],
  ["automation.parentRun", "parentRun"],
  ["automation.taskId", "taskId"],
  ["automation.workflowId", "workflowId"],
  ["automation.draflowRevision", "draflowRevision"],
  ["automation.reviewDigest", "reviewDigest"],
  ["automation.grantStatus", "grantStatus"],
  ["automation.driftKind", "driftKind"],
  ["automation.operationKey", "operationKey"],
  ["automation.httpMethod", "method"],
  ["automation.httpUrl", "url"],
  ["automation.credentialRef", "credentialRef"],
  ["automation.httpStatus", "httpStatus"],
] as const;

const SCHEDULE_FIELD_MAPPINGS = [
  ["schedule.jobId", "jobId"],
  ["schedule.kind", "kind"],
  ["schedule.cronExpr", "cronExpr"],
  ["schedule.slotKey", "slotKey"],
  ["schedule.scheduledFor", "scheduledFor"],
  ["schedule.timeZone", "timeZone"],
  ["schedule.triggerKind", "triggerKind"],
  ["schedule.inactiveDays", "inactiveDays"],
] as const;

const NOTIFICATION_FIELD_MAPPINGS = [
  ["notification.recipientUserId", "recipientUserId"],
  ["notification.kind", "kind"],
  ["notification.digest", "digest"],
  ["notification.itemCount", "itemCount"],
  ["notification.contentPolicy", "contentPolicy"],
  ["notification.messageId", "messageId"],
  ["notification.bounceCount", "bounceCount"],
  ["notification.deliveryStopped", "deliveryStopped"],
] as const;

const RULE_PUBLICATION_FIELD_MAPPINGS = [
  ["rule.ruleId", "ruleId"],
  ["rule.revision", "revision"],
  ["rule.schemaKind", "schemaKind"],
  ["rule.contentDigest", "contentDigest"],
  ["rule.publishedBy", "publishedBy"],
] as const;

const AI_FIELD_MAPPINGS = [
  ["ai.purpose", "purpose"],
  ["ai.model", "model"],
  ["ai.targetType", "targetType"],
  ["ai.targetId", "targetId"],
  ["ai.totalTokens", "totalTokens"],
  ["ai.estimatedCostMicros", "estimatedCostMicros"],
  ["ai.resultNoteId", "resultNoteId"],
  ["ai.proposalId", "proposalId"],
  ["ai.executionId", "executionId"],
  ["ai.outcome", "outcome"],
  ["ai.providerKind", "providerKind"],
] as const;

const APPROVAL_EXTENSION_FIELD_MAPPINGS = [
  ["approval.reassignmentId", "reassignmentId"],
  ["approval.delegationId", "delegationId"],
  ["approval.requestId", "requestId"],
  ["approval.from", "from"],
  ["approval.to", "to"],
  ["approval.startsAt", "startsAt"],
  ["approval.endsAt", "endsAt"],
  ["approval.revokedAt", "revokedAt"],
  ["approval.at", "at"],
] as const;

function buildAuditFields(
  event: OutboxEventRecord,
  scope: ResolvedAuditScope,
  payload: Record<string, unknown>,
): Record<string, string> {
  const fields: Record<string, string> = {
    prood_event_id: event.eventId,
    prood_outbox_id: event.id,
    prood_schema_version: String(event.schemaVersion),
    prood_action: event.action,
    prood_outcome: event.outcome,
    prood_channel: event.channel,
    prood_actor_type: event.actorType,
    prood_target_type: event.targetType,
    prood_scope_kind: scope.kind,
  };

  if (scope.workspaceId) {
    fields.prood_workspace_id = scope.workspaceId;
  }
  if (scope.projectId) {
    fields.prood_project_id = scope.projectId;
  }
  const reasonCode = nonEmptyString(event.reasonCode);
  if (reasonCode) {
    fields.prood_reason_code = reasonCode;
  }

  const isAutomationEvent =
    event.channel === "automation" ||
    event.eventType.startsWith("automation.") ||
    event.action.startsWith("automation.");
  if (isAutomationEvent) {
    for (const [fieldKey, payloadKey] of AUTOMATION_FIELD_MAPPINGS) {
      assignIfPresent(fields, fieldKey, payload[payloadKey]);
    }
    // Rule/run events store the rule id in `target_id` while execute/prepare
    // events store the task id there; preserve that context without copying
    // the raw payload.
    const targetId = nonEmptyString(event.targetId);
    if (
      targetId &&
      fields["automation.rule"] === undefined &&
      event.targetType === "rule"
    ) {
      fields["automation.rule"] = targetId;
    }
    if (
      targetId &&
      fields["automation.taskId"] === undefined &&
      event.targetType === "task"
    ) {
      fields["automation.taskId"] = targetId;
    }
  }

  if (event.eventType === "auth.failed" || event.eventType.startsWith("auth.")) {
    assignIfPresent(fields, "auth.path", payload.path);
    assignIfPresent(fields, "auth.detail", payload.detail);
  }

  const isScheduleEvent =
    event.eventType.startsWith("schedule.") ||
    event.eventType.startsWith("task.due.") ||
    event.eventType === "task.stalled.detected" ||
    event.action.startsWith("schedule.");
  if (isScheduleEvent) {
    for (const [fieldKey, payloadKey] of SCHEDULE_FIELD_MAPPINGS) {
      assignIfPresent(fields, fieldKey, payload[payloadKey]);
    }
  }

  const isNotificationEvent =
    event.eventType.startsWith("notification.") ||
    event.action.startsWith("notification.");
  if (isNotificationEvent) {
    for (const [fieldKey, payloadKey] of NOTIFICATION_FIELD_MAPPINGS) {
      assignIfPresent(fields, fieldKey, payload[payloadKey]);
    }
  }

  const isRulePublicationEvent =
    event.eventType.startsWith("rule.definition.") ||
    event.action.startsWith("rule.definition.");
  if (isRulePublicationEvent) {
    for (const [fieldKey, payloadKey] of RULE_PUBLICATION_FIELD_MAPPINGS) {
      assignIfPresent(fields, fieldKey, payload[payloadKey]);
    }
  }

  if (event.eventType === "mcp.disclosure.authorized" || event.eventType === "mcp.control.changed") {
    assignIfPresent(fields, "mcp.clientId", payload.clientId);
    assignIfPresent(fields, "mcp.resultCount", payload.resultCount);
    if (Array.isArray(payload.filters)) assignIfPresent(fields, "mcp.filters", payload.filters.join(","));
    if (Array.isArray(payload.targetIds)) assignIfPresent(fields, "mcp.targetIds", payload.targetIds.join(","));
  }
  if (event.eventType === "ai.execution.dispatch_authorized") {
    assignIfPresent(fields, "ai.destinationOrigin", payload.destinationOrigin);
    assignIfPresent(fields, "ai.requestedModel", payload.requestedModel);
  }

  const isAiEvent =
    event.eventType.startsWith("ai.") || event.action.startsWith("ai.");
  if (isAiEvent) {
    for (const [fieldKey, payloadKey] of AI_FIELD_MAPPINGS) {
      assignIfPresent(fields, fieldKey, payload[payloadKey]);
    }
  }

  const isApprovalExtensionEvent =
    event.eventType === "approval.reassigned" ||
    event.eventType === "approval.delegation.created" ||
    event.eventType === "approval.delegation.revoked" ||
    event.action === "approval.reassign" ||
    event.action.startsWith("approval.delegation.");
  if (isApprovalExtensionEvent) {
    for (const [fieldKey, payloadKey] of APPROVAL_EXTENSION_FIELD_MAPPINGS) {
      assignIfPresent(fields, fieldKey, payload[payloadKey]);
    }
  }

  return fields;
}

/**
 * Maps a durable outbox row to the Retraced v1.13.1 publisher event body.
 *
 * Only explicitly allow-listed values are copied into `fields`; the raw
 * payload is never serialized, and obvious credential shapes are redacted.
 */
export function mapOutboxEventToRetraced(
  event: OutboxEventRecord,
): RetracedCreateEventInput {
  const payload = readRecord(event.payload);
  const scope = resolveAuditScopeWithIds(event);
  const mapped: RetracedCreateEventInput = {
    action: event.eventType,
    crud: resolveRetracedCrud(event),
    created: event.occurredAt,
    external_id: event.eventId,
    group: { id: scope.groupId, name: scope.groupId },
    is_failure: event.outcome === "denied",
    is_anonymous: false,
    fields: buildAuditFields(event, scope, payload),
  };

  const snapshotActorUserId =
    typeof payload.actorUserId === "string" && payload.actorUserId.trim()
      ? payload.actorUserId.trim()
      : nonEmptyString(event.actorUserId);

  const appId = businessAppAuditActorId(event);
  if (appId) {
    mapped.fields.prood_actor_type = "app";
    if (event.eventType === "business_app.operation.succeeded" && typeof payload.replayed === "boolean") {
      mapped.fields.prood_replayed = String(payload.replayed);
    }
    mapped.actor = { id: appId, name: appId, fields: { actor_type: "app", channel: event.channel } };
  } else if (snapshotActorUserId) {
    mapped.actor = {
      id: snapshotActorUserId,
      name: snapshotActorUserId,
      fields: {
        actor_type: event.actorType,
        channel: event.channel,
      },
    };
    mapped.is_anonymous = false;
  } else if (event.actorType === "anonymous") {
    // Retraced requires actor.id whenever actor is present; omit it entirely
    // and mark the event anonymous instead.
    mapped.is_anonymous = true;
  } else {
    const systemActorId = `system:${event.channel}`;
    mapped.actor = {
      id: systemActorId,
      name: systemActorId,
      fields: {
        actor_type: event.actorType,
        channel: event.channel,
      },
    };
    mapped.is_anonymous = false;
  }

  const targetId = nonEmptyString(event.targetId);
  if (targetId) {
    mapped.target = {
      id: targetId,
      type: event.targetType,
      name: targetId,
    };
  }

  return mapped;
}
