import type {
  AuditLogReaderPort,
  AuditLogSearchResult,
} from "@prood/application";
import type { AuditEventDto } from "@prood/contracts";
import type { ProjectId, UserId, WorkspaceId } from "@prood/domain";
import { resolveAuthorizedAuditGroups } from "./authorization.js";
import {
  decodeViewerCursor,
  encodeViewerCursor,
  type RetracedClient,
  type RetracedEventNode,
} from "./client.js";
import {
  formatProjectAuditGroupId,
  formatWorkspaceAuditGroupId,
  SYSTEM_ENTRY_AUDIT_GROUP_ID,
} from "./mapping.js";

/**
 * Retraced v1.13.1 viewer descriptors have a fixed five-minute TTL.
 */
export const RETRACED_VIEWER_TOKEN_TTL_SECONDS = 300;

const DEFAULT_VIEWER_PAGE_SIZE = 50;
const MAX_VIEWER_PAGE_SIZE = 200;
const WORKSPACE_GROUP_PREFIX = "ws:";
const PROJECT_GROUP_SEGMENT = ":prj:";

interface ParsedAuditGroup {
  kind: "workspace" | "project" | "system_entry" | "unknown";
  workspaceId: string | null;
  projectId: string | null;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function fieldsToRecord(
  fields: ReadonlyArray<{ key: string; value: string }> | null | undefined,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const field of fields ?? []) {
    if (field.key) {
      record[field.key] = field.value;
    }
  }
  return record;
}

function parseAuditGroupId(groupId: string | null): ParsedAuditGroup | null {
  if (!groupId) {
    return null;
  }
  if (groupId === SYSTEM_ENTRY_AUDIT_GROUP_ID) {
    return {
      kind: "system_entry",
      workspaceId: null,
      projectId: null,
    };
  }
  if (!groupId.startsWith(WORKSPACE_GROUP_PREFIX)) {
    return { kind: "unknown", workspaceId: null, projectId: null };
  }
  const rest = groupId.slice(WORKSPACE_GROUP_PREFIX.length);
  const separator = rest.indexOf(PROJECT_GROUP_SEGMENT);
  if (separator === -1) {
    return rest
      ? { kind: "workspace", workspaceId: rest, projectId: null }
      : { kind: "unknown", workspaceId: null, projectId: null };
  }
  const workspaceId = rest.slice(0, separator);
  const projectId = rest.slice(separator + PROJECT_GROUP_SEGMENT.length);
  if (!workspaceId || !projectId) {
    return { kind: "unknown", workspaceId: null, projectId: null };
  }
  return { kind: "project", workspaceId, projectId };
}

function resolveScopeKind(
  parsed: ParsedAuditGroup | null,
  fieldScopeKind: string | null,
): string | null {
  if (parsed?.kind === "workspace" || parsed?.kind === "project") {
    return parsed.kind;
  }
  if (parsed?.kind === "system_entry") {
    return "system_entry";
  }
  if (parsed?.kind === "unknown") {
    return null;
  }
  if (
    fieldScopeKind === "workspace" ||
    fieldScopeKind === "project" ||
    fieldScopeKind === "system_entry"
  ) {
    return fieldScopeKind;
  }
  return null;
}

/**
 * Maps a Retraced search node into the stable Prood audit DTO.
 *
 * `group.id` is authoritative for tenant scope: a misrouted or malicious node
 * in `sys:entry`/an unknown group can never acquire a workspace id from
 * optional fields.
 */
export function normalizeRetracedNodeToAuditEvent(
  node: RetracedEventNode,
): AuditEventDto {
  const fields = fieldsToRecord(node.fields);
  const actorFields = fieldsToRecord(node.actor?.fields);
  const groupId = nonEmpty(node.group?.id);
  const parsed = parseAuditGroupId(groupId);
  const tenantless =
    parsed?.kind === "system_entry" || parsed?.kind === "unknown";
  const fieldWorkspaceId = nonEmpty(fields.prood_workspace_id);
  const fieldProjectId = nonEmpty(fields.prood_project_id);
  const workspaceId = tenantless
    ? null
    : parsed
      ? parsed.workspaceId
      : fieldWorkspaceId;
  const projectId = tenantless
    ? null
    : parsed
      ? parsed.projectId
      : workspaceId
        ? fieldProjectId
        : null;
  const actorType =
    nonEmpty(fields.prood_actor_type) ??
    nonEmpty(actorFields.actor_type) ??
    (node.is_anonymous === true ? "anonymous" : null);
  const outcome =
    nonEmpty(fields.prood_outcome)?.toLowerCase() === "denied" ||
    node.is_failure === true
      ? "denied"
      : "succeeded";

  return {
    id: node.id,
    eventId: nonEmpty(node.external_id) ?? nonEmpty(fields.prood_event_id),
    action: node.action,
    crud: node.crud,
    occurredAt: nonEmpty(node.created) ?? nonEmpty(node.canonical_time),
    receivedAt: nonEmpty(node.received),
    outcome,
    channel: nonEmpty(fields.prood_channel) ?? nonEmpty(actorFields.channel),
    actorId: nonEmpty(node.actor?.id),
    actorName: nonEmpty(node.actor?.name),
    actorType,
    isAnonymous: node.is_anonymous === true || actorType === "anonymous",
    targetType:
      nonEmpty(fields.prood_target_type) ?? nonEmpty(node.target?.type),
    targetId: nonEmpty(node.target?.id),
    reasonCode: nonEmpty(fields.prood_reason_code),
    scopeKind: resolveScopeKind(
      parsed,
      nonEmpty(fields.prood_scope_kind),
    ),
    workspaceId,
    projectId,
    groupId,
    fields,
  };
}

function viewerPageSize(limit: number): number {
  return Math.min(MAX_VIEWER_PAGE_SIZE, Math.max(limit, DEFAULT_VIEWER_PAGE_SIZE));
}

function isWorkspaceGroupId(
  groupId: string | null,
  workspaceId: WorkspaceId,
): boolean {
  if (!groupId) {
    return false;
  }
  const workspaceGroupId = formatWorkspaceAuditGroupId(workspaceId);
  return (
    groupId === workspaceGroupId ||
    groupId.startsWith(`${workspaceGroupId}${PROJECT_GROUP_SEGMENT}`)
  );
}

/**
 * Retraced-backed implementation of the pure `AuditLogReaderPort`.
 *
 * Project-scoped reads use the PR 13b ViewerToken -> ViewerSession -> viewer
 * GraphQL path so a project admin only ever receives that exact project group.
 * Workspace-wide reads use Publisher GraphQL with the authorized group set and
 * an explicit Prood-side group filter.
 */
export function createRetracedAuditLogPort(
  client: RetracedClient,
): AuditLogReaderPort {
  return {
    viewerTokenTtlSeconds: RETRACED_VIEWER_TOKEN_TTL_SECONDS,

    async searchProjectScope(input: {
      workspaceId: WorkspaceId;
      projectId: ProjectId;
      actorUserId: UserId;
      query?: string;
      limit: number;
      cursor?: string;
    }): Promise<AuditLogSearchResult> {
      const groupId = formatProjectAuditGroupId(
        input.workspaceId,
        input.projectId,
      );
      const pageSize = viewerPageSize(input.limit);
      const decodedCursor =
        input.cursor !== undefined ? decodeViewerCursor(input.cursor) : null;
      const seenExternalIds = new Set<string>(
        decodedCursor?.seenExternalIds ?? [],
      );

      const viewerToken = await client.createViewerToken({
        groupId,
        actorId: input.actorUserId,
        isAdmin: false,
      });
      const session = await client.exchangeViewerSession(viewerToken.token);
      const result = await client.searchViewerEvents({
        sessionToken: session.token,
        ...(input.query !== undefined ? { query: input.query } : {}),
        last: pageSize,
        ...(decodedCursor?.upstreamCursor !== undefined
          ? { before: decodedCursor.upstreamCursor }
          : {}),
        skipViewLogEvent: true,
      });

      const events: AuditEventDto[] = [];
      let lastConsumedCursor: string | null =
        decodedCursor?.upstreamCursor ?? null;
      let lastEdgeCursor: string | null = null;
      let hitLimitWithRemainder = false;

      for (const edge of result.edges) {
        const edgeCursor = nonEmpty(edge.cursor);
        if (edgeCursor !== null) {
          lastEdgeCursor = edgeCursor;
        }
        // Defense in depth: a ViewerToken is bound to one group, but never
        // trust the upstream response to have honored that boundary.
        if (edge.node.group?.id !== groupId) {
          if (edgeCursor !== null) {
            lastConsumedCursor = edgeCursor;
          }
          continue;
        }
        const externalId = nonEmpty(edge.node.external_id);
        if (
          externalId !== null &&
          seenExternalIds.has(externalId)
        ) {
          if (edgeCursor !== null) {
            lastConsumedCursor = edgeCursor;
          }
          continue;
        }
        if (events.length >= input.limit) {
          hitLimitWithRemainder = true;
          break;
        }
        if (externalId !== null) {
          seenExternalIds.add(externalId);
        }
        events.push(normalizeRetracedNodeToAuditEvent(edge.node));
        if (edgeCursor !== null) {
          lastConsumedCursor = edgeCursor;
        }
      }

      const moreFromViewer = result.pageInfo.hasPreviousPage;
      let resumeCursor: string | null = null;
      if (hitLimitWithRemainder) {
        // Stop exactly after the last emitted (or skipped) edge so the next
        // call never rewinds over adjacent duplicates.
        resumeCursor = lastConsumedCursor;
      } else if (events.length >= input.limit) {
        resumeCursor = moreFromViewer ? lastConsumedCursor : null;
      } else {
        resumeCursor =
          moreFromViewer &&
          lastEdgeCursor !== null &&
          lastEdgeCursor !== decodedCursor?.upstreamCursor
            ? lastEdgeCursor
            : null;
      }

      const nextCursor =
        resumeCursor !== null
          ? encodeViewerCursor(resumeCursor, seenExternalIds)
          : null;

      return {
        events,
        hasMore: nextCursor !== null,
        nextCursor,
      };
    },

    async searchWorkspaceScope(input: {
      workspaceId: WorkspaceId;
      query?: string;
      limit: number;
      cursor?: string;
    }): Promise<AuditLogSearchResult> {
      const groups = resolveAuthorizedAuditGroups({
        role: "workspace_admin",
        workspaceId: input.workspaceId,
      });
      const result = await client.queryAuthorizedEvents({
        allowedGroupIds: groups.allowedGroupIds,
        ...(groups.allowedWorkspacePrefix
          ? { allowedWorkspacePrefix: groups.allowedWorkspacePrefix }
          : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        order: "desc",
        maxPages: 20,
        deduplicateByExternalId: true,
      });

      const events = result.edges
        .filter((edge) =>
          isWorkspaceGroupId(
            nonEmpty(edge.node.group?.id),
            input.workspaceId,
          ),
        )
        .map((edge) => normalizeRetracedNodeToAuditEvent(edge.node));

      return {
        events,
        hasMore: result.nextCursor !== null,
        nextCursor: result.nextCursor,
      };
    },

    async revokeViewerSessions(input: {
      workspaceId: WorkspaceId;
      projectId?: ProjectId;
      actorUserId: UserId;
    }): Promise<void> {
      const groupId = input.projectId
        ? formatProjectAuditGroupId(input.workspaceId, input.projectId)
        : formatWorkspaceAuditGroupId(input.workspaceId);
      await client.revokeViewerSessions({
        groupId,
        actorId: input.actorUserId,
      });
    },
  };
}
