import type {
  ProjectId,
  ProjectVisibility,
  WorkspaceId,
} from "@prood/domain";

/**
 * UI-facing audit role. Instance-wide auditing is intentionally outside the
 * workspace/project viewer contract implemented by PR 14.
 */
export type AuditViewerRoleDto = "workspace_admin" | "project_admin";

/**
 * Normalized Retraced event as exposed to the Prood audit viewer.
 *
 * `id` is the Retraced event id, while `eventId` is Prood's immutable outbox
 * event id (Retraced `external_id`). All optional fields are normalized from
 * Retraced fields and the event group by the integration adapter.
 */
export interface AuditEventDto {
  id: string;
  eventId: string | null;
  action: string;
  crud: string;
  occurredAt: string | null;
  receivedAt: string | null;
  outcome: "succeeded" | "denied";
  channel: string | null;
  actorId: string | null;
  actorName: string | null;
  actorType: string | null;
  isAnonymous: boolean;
  targetType: string | null;
  targetId: string | null;
  reasonCode: string | null;
  scopeKind: string | null;
  workspaceId: string | null;
  projectId: string | null;
  groupId: string | null;
  fields: Record<string, string>;
}

/** Project visible to an audit viewer, including private projects the viewer administers. */
export interface AuditProjectScopeItemDto {
  id: ProjectId;
  name: string;
  visibility: ProjectVisibility;
}

/** Resolved viewer scope for one workspace, re-evaluated from the database per request. */
export interface AuditViewerScopeResponse {
  workspaceId: WorkspaceId;
  role: AuditViewerRoleDto;
  canViewWorkspaceEvents: boolean;
  allowedProjects: AuditProjectScopeItemDto[];
  retracedConfigured: boolean;
  /** Retraced viewer descriptor TTL; 300 seconds for Retraced v1.13.1. */
  viewerTokenTtlSeconds: number;
}

export interface AuditEventsSearchScopeDto {
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  role: AuditViewerRoleDto;
}

export interface AuditEventsSearchResponse {
  events: AuditEventDto[];
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  scope: AuditEventsSearchScopeDto;
}

/** JSON export envelope written by `GET /api/v1/workspaces/:workspaceId/audit/export?format=json`. */
export interface AuditExportJsonPayload {
  exportedAt: string;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  role: AuditViewerRoleDto;
  totalCount: number;
  truncated: boolean;
  events: AuditEventDto[];
}

export type AuditBackpressureMode = "off" | "enforce";

export type AuditBackpressureReason =
  | "max_pending_exceeded"
  | "max_age_exceeded"
  | "max_failed_exceeded"
  | "probe_failed";

export interface AuditBackpressurePolicyDto {
  mode: AuditBackpressureMode;
  maxPending: number;
  maxAgeSeconds: number;
  maxFailed: number;
  cacheTtlMs: number;
  retryAfterSeconds: number;
}

export interface AuditBackpressureStatusResponse {
  contractVersion: 1;
  active: boolean;
  mode: AuditBackpressureMode;
  reasons: AuditBackpressureReason[];
  undelivered: number;
  pending: number;
  leased: number;
  failed: number;
  oldestUndeliveredOccurredAt: string | null;
  oldestUndeliveredAgeSeconds: number | null;
  evaluatedAt: string;
  policy: AuditBackpressurePolicyDto;
  rejectedCount: number;
}
