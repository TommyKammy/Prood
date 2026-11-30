export {
  RetracedDispatchError,
  isRetryableRetracedDispatchError,
  type RetracedDispatchErrorOptions,
} from "./errors.js";

export {
  SYSTEM_ENTRY_AUDIT_GROUP_ID,
  formatProjectAuditGroupId,
  formatWorkspaceAuditGroupId,
  mapOutboxEventToRetraced,
  resolveAuditScope,
  resolveAuditScopeWithIds,
  resolveRetracedCrud,
  type AuditScope,
  type AuditScopeKind,
  type ResolvedAuditScope,
  type RetracedAuditActor,
  type RetracedAuditGroup,
  type RetracedAuditTarget,
  type RetracedCreateEventInput,
  type RetracedCrud,
} from "./mapping.js";

export {
  isAuditGroupAuthorized,
  normalizeAuditGroupPrefix,
  resolveAuthorizedAuditGroups,
  type AuditGroupScope,
  type AuditViewerRole,
  type AuthorizedAuditGroups,
  type ResolveAuthorizedAuditGroupsInput,
} from "./authorization.js";

export {
  RETRACED_SEARCH_QUERY,
  createRetracedClient,
  type RetracedAuditField,
  type RetracedAuthorizedSearchResult,
  type RetracedClient,
  type RetracedClientOptions,
  type RetracedEventActor,
  type RetracedEventEdge,
  type RetracedEventNode,
  type RetracedEventTarget,
  type RetracedFetch,
  type RetracedPageInfo,
  type RetracedQueryAuthorizedEventsInput,
  type RetracedSearchInput,
  type RetracedSearchResult,
  type RetracedViewerSearchInput,
  type RetracedViewerSession,
  type RetracedViewerTokenInput,
} from "./client.js";

export {
  createRetracedClientFromEnv,
  createRetracedOutboxDispatcherFromEnv,
  resolveRetracedEnvConfig,
  type RetracedEnv,
  type RetracedEnvConfig,
} from "./env.js";

export {
  RETRACED_VIEWER_TOKEN_TTL_SECONDS,
  createRetracedAuditLogPort,
  normalizeRetracedNodeToAuditEvent,
} from "./adapter.js";
