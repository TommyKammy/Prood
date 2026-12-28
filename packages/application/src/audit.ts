import type {
  ApiErrorCode,
  AuditEventDto,
  AuditEventsSearchResponse,
  AuditExportJsonPayload,
  AuditProjectScopeItemDto,
  AuditViewerRoleDto,
  AuditViewerScopeResponse,
} from "@prood/contracts";
import {
  sanitizeCsvFormulaCell,
  isValidEntityId,
  OUTBOX_SCHEMA_VERSION,
  resolveEffectiveProjectRole,
  type AuditActorContext,
  type ProjectId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { AuthorizationEvaluatorPort } from "./authz-port.js";
import type { IdGenerator } from "./id.js";
import type { Clock } from "./index.js";
import type {
  ProjectRecord,
  TransactionRepositories,
  UnitOfWork,
} from "./persistence.js";
import { evaluateProjectAuthzInTx } from "./work-helpers.js";

export const DEFAULT_AUDIT_SEARCH_LIMIT = 50;
export const MAX_AUDIT_SEARCH_LIMIT = 100;
export const DEFAULT_AUDIT_EXPORT_LIMIT = 500;
export const MAX_AUDIT_EXPORT_LIMIT = 1_000;
export const MAX_AUDIT_SCAN_PAGES = 10;
export const AUDIT_READ_DENIED_EVENT_TYPE = "audit.read.denied";
export const AUDIT_EXPORTED_EVENT_TYPE = "audit.exported";

const DEFAULT_VIEWER_TOKEN_TTL_SECONDS = 300;
const MAX_FILTER_LENGTH = 256;
const MAX_CURSOR_LENGTH = 32_768;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/g;
const ALLOWED_CHANNELS = new Set([
  "web",
  "mcp",
  "api",
  "automation",
  "system",
]);

export interface AuditLogSearchResult {
  events: AuditEventDto[];
  hasMore: boolean;
  nextCursor: string | null;
}

/**
 * Runtime-independent read port for the audit log. Implemented by
 * `@prood/integration-retraced` and injected from the Node entrypoint so that
 * `apps/server/src/app.ts` stays Cloudflare-Workers portable.
 */
export interface AuditLogReaderPort {
  readonly viewerTokenTtlSeconds: number;
  searchProjectScope(input: {
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    actorUserId: UserId;
    query?: string;
    limit: number;
    cursor?: string;
  }): Promise<AuditLogSearchResult>;
  searchWorkspaceScope(input: {
    workspaceId: WorkspaceId;
    query?: string;
    limit: number;
    cursor?: string;
  }): Promise<AuditLogSearchResult>;
  revokeViewerSessions?(input: {
    workspaceId: WorkspaceId;
    projectId?: ProjectId;
    actorUserId: UserId;
  }): Promise<void>;
}

export interface AuditUseCaseDeps {
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
  auditLog?: AuditLogReaderPort;
  authzEvaluator?: AuthorizationEvaluatorPort;
}

export interface AuditSearchQuery {
  projectId?: ProjectId;
  q?: string;
  action?: string;
  channel?: string;
  outcome?: string;
  actorId?: string;
  limit?: number;
  cursor?: string;
}

export interface AuditExportInput extends Omit<AuditSearchQuery, "cursor"> {
  format: string;
}

export interface AuditExportArtifact {
  content: string;
  contentType: string;
  filename: string;
  totalCount: number;
  truncated: boolean;
}

export type AuditUseCaseResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: 400 | 403 | 404 | 502 | 503;
      code: ApiErrorCode;
      messageKey: string;
    };

interface ResolvedAuditScope {
  workspaceId: WorkspaceId;
  role: AuditViewerRoleDto;
  canViewWorkspaceEvents: boolean;
  allowedProjects: AuditProjectScopeItemDto[];
}

interface NormalizedAuditFilters {
  projectId?: ProjectId;
  q?: string;
  action?: string;
  channel?: string;
  outcome?: "succeeded" | "denied";
  actorId?: string;
  limit: number;
  cursor?: string;
}

function fail<T>(
  status: 400 | 403 | 404 | 502 | 503,
  code: ApiErrorCode,
  messageKey: string,
): AuditUseCaseResult<T> {
  return { ok: false, status, code, messageKey };
}

function sanitizeFilterText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value.replace(CONTROL_CHAR_PATTERN, " ").trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > MAX_FILTER_LENGTH
    ? cleaned.slice(0, MAX_FILTER_LENGTH)
    : cleaned;
}

function readStatusCode(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") {
    return undefined;
  }
  const value = (error as { statusCode?: unknown }).statusCode;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function mapAuditReaderError<T>(error: unknown): AuditUseCaseResult<T> {
  if (error instanceof RangeError) {
    return fail(400, "VALIDATION_ERROR", "error.validation");
  }
  const statusCode = readStatusCode(error);
  if (
    statusCode !== undefined &&
    statusCode >= 400 &&
    statusCode < 500 &&
    statusCode !== 408 &&
    statusCode !== 429
  ) {
    // Retraced rejected credentials or the request itself: the local gateway
    // cannot serve audit data, but this is not a transient outage.
    return fail(502, "AUDIT_UNAVAILABLE", "error.auditUnavailable");
  }
  return fail(503, "AUDIT_UNAVAILABLE", "error.auditUnavailable");
}

function toProjectScopeItem(record: ProjectRecord): AuditProjectScopeItemDto {
  return {
    id: record.id,
    name: record.name,
    visibility: record.visibility,
  };
}

function quoteRetracedTerm(value: string): string {
  return /[\s"\\]/.test(value) ? JSON.stringify(value) : value;
}

/**
 * Builds a conservative Retraced v1.13.1 search expression using structured
 * keywords (`action:`, `actor.id:`, `external_id:`). Free-text substring
 * queries (`q`) are intentionally filtered in `matchesAuditFilters` rather than
 * forwarded to PostgreSQL English `to_tsvector`, avoiding missed substring /
 * non-English matches and preventing crafted `received:...` terms from causing
 * upstream HTTP 400 errors.
 */
export function buildAuditUpstreamQuery(input: {
  q?: string;
  action?: string;
  actorId?: string;
}): string | undefined {
  const terms: string[] = [];
  if (input.action) {
    terms.push(`action:${quoteRetracedTerm(input.action)}`);
  }
  if (input.actorId) {
    terms.push(`actor.id:${quoteRetracedTerm(input.actorId)}`);
  }
  if (input.q && isValidEntityId("evt", input.q)) {
    terms.push(`external_id:${quoteRetracedTerm(input.q)}`);
  }
  return terms.length > 0 ? terms.join(" ") : undefined;
}

function normalizeLimit(
  raw: unknown,
  defaultLimit: number,
  maxLimit: number,
): number | null {
  if (raw === undefined) {
    return defaultLimit;
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    return null;
  }
  return Math.min(raw, maxLimit);
}

function normalizeFilters(
  input: AuditSearchQuery,
  defaultLimit: number,
  maxLimit: number,
): AuditUseCaseResult<NormalizedAuditFilters> {
  const channel =
    typeof input.channel === "string" && input.channel.trim()
      ? input.channel.trim().toLowerCase()
      : undefined;
  if (channel !== undefined && !ALLOWED_CHANNELS.has(channel)) {
    return fail(400, "VALIDATION_ERROR", "error.validation");
  }

  const outcome =
    typeof input.outcome === "string" && input.outcome.trim()
      ? input.outcome.trim().toLowerCase()
      : undefined;
  if (outcome !== undefined && outcome !== "succeeded" && outcome !== "denied") {
    return fail(400, "VALIDATION_ERROR", "error.validation");
  }

  const limit = normalizeLimit(input.limit, defaultLimit, maxLimit);
  if (limit === null) {
    return fail(400, "VALIDATION_ERROR", "error.validation");
  }

  let cursor: string | undefined;
  if (input.cursor !== undefined && input.cursor !== "") {
    if (typeof input.cursor !== "string") {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    const trimmed = input.cursor.trim();
    if (trimmed) {
      if (
        trimmed.length > MAX_CURSOR_LENGTH ||
        CONTROL_CHAR_PATTERN.test(trimmed)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      cursor = trimmed;
    }
  }

  let projectId: ProjectId | undefined;
  if (input.projectId !== undefined) {
    if (typeof input.projectId !== "string") {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    const trimmed = input.projectId.trim();
    if (trimmed) {
      // Format validation intentionally happens during authorization so an
      // invalid or foreign project id always yields an indistinguishable 404.
      projectId = trimmed as ProjectId;
    }
  }

  const q = sanitizeFilterText(input.q);
  const action = sanitizeFilterText(input.action);
  const actorId = sanitizeFilterText(input.actorId);

  return {
    ok: true,
    data: {
      ...(projectId !== undefined ? { projectId } : {}),
      ...(q !== undefined ? { q } : {}),
      ...(action !== undefined ? { action } : {}),
      ...(channel !== undefined ? { channel } : {}),
      ...(outcome !== undefined
        ? { outcome: outcome as "succeeded" | "denied" }
        : {}),
      ...(actorId !== undefined ? { actorId } : {}),
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
    },
  };
}

function matchesAuditFilters(
  event: AuditEventDto,
  filters: NormalizedAuditFilters,
): boolean {
  if (filters.action !== undefined) {
    if (filters.action.endsWith("*")) {
      const prefix = filters.action.slice(0, -1);
      if (!prefix || !event.action.startsWith(prefix)) {
        return false;
      }
    } else if (event.action !== filters.action) {
      return false;
    }
  }
  if (filters.channel !== undefined && event.channel !== filters.channel) {
    return false;
  }
  if (filters.outcome !== undefined && event.outcome !== filters.outcome) {
    return false;
  }
  if (filters.actorId !== undefined && event.actorId !== filters.actorId) {
    return false;
  }
  if (filters.q !== undefined) {
    const needle = filters.q.toLowerCase();
    const haystack = [
      event.action,
      event.actorId,
      event.targetId,
      event.reasonCode,
      event.eventId,
      ...Object.values(event.fields ?? {}),
    ]
      .filter((value): value is string => typeof value === "string" && !!value)
      .join("\n")
      .toLowerCase();
    if (!haystack.includes(needle)) {
      return false;
    }
  }
  return true;
}

/**
 * Defense in depth: even a buggy or compromised adapter must not be able to
 * surface `sys:entry` or another workspace's events through this use case.
 */
function isEventInScope(
  event: AuditEventDto,
  workspaceId: WorkspaceId,
  projectId: ProjectId | null,
): boolean {
  if (!event.workspaceId || event.workspaceId !== workspaceId) {
    return false;
  }
  if (event.scopeKind === "system_entry") {
    return false;
  }
  if (projectId !== null && event.projectId !== projectId) {
    return false;
  }
  return true;
}

function csvCell(value: unknown): string {
  const text =
    value === null || value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : String(value);
  // Neutralize spreadsheet formula injection before RFC 4180 quoting.
  const guarded = sanitizeCsvFormulaCell(text);
  return /[",\r\n\t]/.test(guarded)
    ? `"${guarded.replace(/"/g, '""')}"`
    : guarded;
}

const CSV_COLUMNS = [
  "id",
  "eventId",
  "action",
  "crud",
  "occurredAt",
  "receivedAt",
  "outcome",
  "channel",
  "actorId",
  "actorName",
  "actorType",
  "isAnonymous",
  "targetType",
  "targetId",
  "reasonCode",
  "scopeKind",
  "workspaceId",
  "projectId",
  "groupId",
  "fields",
] as const;

/** RFC 4180 CSV with formula-injection neutralization for every data cell. */
export function serializeAuditEventsCsv(
  events: readonly AuditEventDto[],
): string {
  const rows: string[] = [CSV_COLUMNS.map((column) => csvCell(column)).join(",")];
  for (const event of events) {
    rows.push(
      [
        event.id,
        event.eventId,
        event.action,
        event.crud,
        event.occurredAt,
        event.receivedAt,
        event.outcome,
        event.channel,
        event.actorId,
        event.actorName,
        event.actorType,
        event.isAnonymous,
        event.targetType,
        event.targetId,
        event.reasonCode,
        event.scopeKind,
        event.workspaceId,
        event.projectId,
        event.groupId,
        JSON.stringify(event.fields),
      ]
        .map((value) => csvCell(value))
        .join(","),
    );
  }
  return `${rows.join("\r\n")}\r\n`;
}

function buildExportFilename(
  format: "json" | "csv",
  workspaceId: WorkspaceId,
  projectId: ProjectId | null,
  nowIso: string,
): string {
  const compact = nowIso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const scope = projectId ?? workspaceId;
  return `prood-audit-${compact}-${scope}.${format}`;
}

/** Caller has checked active workspace administrator membership. */
export function evaluateWorkspaceAdminAudit(
  evaluator: AuthorizationEvaluatorPort,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  auditAction: "read" | "export",
) {
  return evaluator.evaluate({
    entryPoint: "api",
    action: auditAction,
    resourceType: "audit_log",
    resourceId: workspaceId,
    resourceVersion: "1",
    workspaceId,
    projectVisibility: "workspace",
    projectArchived: false,
    projectDeleted: false,
    actorUserId: actor.userId,
    actorType:
      actor.actorType === "user" || actor.actorType === "anonymous"
        ? "human"
        : "service",
    actorActive: true,
    workspaceRole: "admin",
    projectMembershipRole: null,
    effectiveRole: "admin",
    accessEpoch: "v1:admin:none:1",
    expectedAccessEpoch: "v1:admin:none:1",
    legacyAllowed: true,
  });
}

export function createAuditUseCases(deps: AuditUseCaseDeps) {
  const viewerTokenTtlSeconds =
    deps.auditLog?.viewerTokenTtlSeconds ?? DEFAULT_VIEWER_TOKEN_TTL_SECONDS;

  async function appendDenied(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    params: {
      workspaceId: WorkspaceId | null;
      projectId: ProjectId | null;
      targetType: string;
      targetId: string | null;
      reasonCode: string;
      extraPayload?: Record<string, unknown>;
    },
  ): Promise<void> {
    const occurredAt = deps.clock.now().toISOString();
    await repos.outbox.append({
      id: deps.idGenerator.next("out"),
      eventId: deps.idGenerator.next("evt"),
      schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      eventType: AUDIT_READ_DENIED_EVENT_TYPE,
      action: "audit.read",
      outcome: "denied",
      actorUserId: actor.userId,
      actorType: actor.actorType,
      channel: actor.channel,
      targetType: params.targetType,
      targetId: params.targetId,
      reasonCode: params.reasonCode,
      payload: {
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
        ...(params.projectId ? { projectId: params.projectId } : {}),
        ...(actor.userId ? { actorUserId: actor.userId } : {}),
        ...(params.extraPayload ?? {}),
      },
      occurredAt,
    });
  }

  async function appendExported(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    params: {
      workspaceId: WorkspaceId;
      projectId: ProjectId | null;
      format: "json" | "csv";
      count: number;
      truncated: boolean;
    },
  ): Promise<void> {
    const occurredAt = deps.clock.now().toISOString();
    await repos.outbox.append({
      id: deps.idGenerator.next("out"),
      eventId: deps.idGenerator.next("evt"),
      schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      eventType: AUDIT_EXPORTED_EVENT_TYPE,
      action: "audit.export",
      outcome: "succeeded",
      actorUserId: actor.userId,
      actorType: actor.actorType,
      channel: actor.channel,
      targetType: params.projectId ? "project" : "workspace",
      targetId: params.projectId ?? params.workspaceId,
      reasonCode: null,
      payload: {
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        workspaceId: params.workspaceId,
        ...(params.projectId ? { projectId: params.projectId } : {}),
        ...(actor.userId ? { actorUserId: actor.userId } : {}),
        format: params.format,
        count: params.count,
        truncated: params.truncated,
      },
      occurredAt,
    });
  }

  async function resolveScope(
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    auditAction: "read" | "export" = "read",
  ): Promise<AuditUseCaseResult<ResolvedAuditScope>> {
    if (!isValidEntityId("wks", workspaceId as string)) {
      const requestedWorkspaceId = workspaceId.slice(0, 128);
      await deps.uow.run((repos) =>
        appendDenied(repos, actor, {
          workspaceId: null,
          projectId: null,
          targetType: "workspace",
          targetId: requestedWorkspaceId,
          reasonCode: "FORBIDDEN",
          extraPayload: { requestedWorkspaceId },
        }),
      );
      return fail(403, "FORBIDDEN", "error.forbidden");
    }

    return deps.uow.run(async (repos) => {
      const workspace = await repos.workspaces.findById(workspaceId);
      if (!workspace) {
        const requestedWorkspaceId = workspaceId.slice(0, 128);
        // Never reveal that another tenant's workspace exists. There is no
        // valid FK target for an unknown workspace, so the denial is recorded
        // as an entry-level (tenantless) event.
        await appendDenied(repos, actor, {
          workspaceId: null,
          projectId: null,
          targetType: "workspace",
          targetId: requestedWorkspaceId,
          reasonCode: "FORBIDDEN",
          extraPayload: { requestedWorkspaceId },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      if (!actor.userId) {
        await appendDenied(repos, actor, {
          workspaceId,
          projectId: null,
          targetType: "workspace",
          targetId: workspaceId,
          reasonCode: "FORBIDDEN",
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      const userLookup = repos.users?.findById;
      if (typeof userLookup === "function") {
        const user = await userLookup.call(repos.users, actor.userId);
        if (user && user.disabledAt != null) {
          await appendDenied(repos, actor, {
            workspaceId,
            projectId: null,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: "FORBIDDEN",
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
      }

      const membership = await repos.memberships.findByWorkspaceAndUser(
        workspaceId,
        actor.userId,
      );
      if (!membership) {
        await appendDenied(repos, actor, {
          workspaceId,
          projectId: null,
          targetType: "workspace",
          targetId: workspaceId,
          reasonCode: "FORBIDDEN",
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      const accessKitActive = Boolean(
        deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off",
      );
      const projects = (
        await repos.projects.listByWorkspace(workspaceId)
      ).filter((project) => project.archivedAt == null);
      if (membership.role === "admin") {
        if (!accessKitActive || !deps.authzEvaluator) {
          return {
            ok: true,
            data: {
              workspaceId,
              role: "workspace_admin",
              canViewWorkspaceEvents: true,
              allowedProjects: projects.map(toProjectScopeItem),
            },
          };
        }
        const wsAuditResult = evaluateWorkspaceAdminAudit(
          deps.authzEvaluator, actor, workspaceId, auditAction,
        );
        const allowedProjects: AuditProjectScopeItemDto[] = [];
        let projectDeniedByDual: {
          reasonCode?: string;
          policyRevision?: number;
        } | null = null;
        for (const project of projects) {
          const prjAuditAuthz = await evaluateProjectAuthzInTx({
            evaluator: deps.authzEvaluator,
            repos,
            actor,
            project,
            resourceType: "audit_log",
            resourceId: project.id,
            resourceVersion: project.version,
            action: auditAction,
            legacyAllowed: true,
            entryPoint: "api",
          });
          if (prjAuditAuthz.allowed) {
            allowedProjects.push(toProjectScopeItem(project));
          } else if (
            !projectDeniedByDual &&
            prjAuditAuthz.deniedByDualEnforcement
          ) {
            projectDeniedByDual = {
              reasonCode: prjAuditAuthz.reasonCode,
              policyRevision: prjAuditAuthz.policyRevision,
            };
          }
        }
        if (!wsAuditResult.allowed && allowedProjects.length === 0) {
          const dualDeny =
            wsAuditResult.deniedByDualEnforcement ||
            projectDeniedByDual !== null;
          await appendDenied(repos, actor, {
            workspaceId,
            projectId: null,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: dualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
            extraPayload: {
              role: membership.role,
              ...(wsAuditResult.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: wsAuditResult.reasonCode,
                    policyRevision: wsAuditResult.policyRef?.revision,
                  }
                : projectDeniedByDual
                  ? {
                      accessKitReasonCode: projectDeniedByDual.reasonCode,
                      policyRevision: projectDeniedByDual.policyRevision,
                    }
                  : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (!wsAuditResult.allowed) {
          return {
            ok: true,
            data: {
              workspaceId,
              role: "project_admin",
              canViewWorkspaceEvents: false,
              allowedProjects,
            },
          };
        }
        return {
          ok: true,
          data: {
            workspaceId,
            role: "workspace_admin",
            canViewWorkspaceEvents: true,
            allowedProjects,
          },
        };
      }

      const allowedProjects: AuditProjectScopeItemDto[] = [];
      let projectDeniedByDual: {
        reasonCode?: string;
        policyRevision?: number;
      } | null = null;
      for (const project of projects) {
        const projectMembership = await repos.projects.findMembership(
          project.id,
          actor.userId,
        );
        const effectiveRole = resolveEffectiveProjectRole({
          workspaceRole: membership.role,
          projectVisibility: project.visibility,
          projectMembershipRole: projectMembership?.role ?? null,
        });
        if (effectiveRole === "admin") {
          if (accessKitActive) {
            const prjAuditAuthz = await evaluateProjectAuthzInTx({
              evaluator: deps.authzEvaluator,
              repos,
              actor,
              project,
              resourceType: "audit_log",
              resourceId: project.id,
              resourceVersion: project.version,
              action: auditAction,
              legacyAllowed: true,
              entryPoint: "api",
            });
            if (!prjAuditAuthz.allowed) {
              if (!projectDeniedByDual && prjAuditAuthz.deniedByDualEnforcement) {
                projectDeniedByDual = {
                  reasonCode: prjAuditAuthz.reasonCode,
                  policyRevision: prjAuditAuthz.policyRevision,
                };
              }
              continue;
            }
          }
          allowedProjects.push(toProjectScopeItem(project));
        } else if (accessKitActive) {
          await evaluateProjectAuthzInTx({
            evaluator: deps.authzEvaluator,
            repos,
            actor,
            project,
            resourceType: "audit_log",
            resourceId: project.id,
            resourceVersion: project.version,
            action: auditAction,
            legacyAllowed: false,
            entryPoint: "api",
          });
        }
      }

      if (allowedProjects.length === 0) {
        await appendDenied(repos, actor, {
          workspaceId,
          projectId: null,
          targetType: "workspace",
          targetId: workspaceId,
          reasonCode: projectDeniedByDual ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
          extraPayload: {
            role: membership.role,
            ...(projectDeniedByDual
              ? {
                  accessKitReasonCode: projectDeniedByDual.reasonCode,
                  policyRevision: projectDeniedByDual.policyRevision,
                }
              : {}),
          },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      return {
        ok: true,
        data: {
          workspaceId,
          role: "project_admin",
          canViewWorkspaceEvents: false,
          allowedProjects,
        },
      };
    });
  }

  async function recordProjectDenied(
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    projectId: ProjectId,
  ): Promise<void> {
    const requestedProjectId = projectId.slice(0, 128);
    await deps.uow.run((repos) =>
      appendDenied(repos, actor, {
        // Keep the denial in the workspace group instead of writing into a
        // private project group the caller was not allowed to inspect.
        workspaceId,
        projectId: null,
        targetType: "project",
        targetId: requestedProjectId,
        reasonCode: "NOT_FOUND",
        extraPayload: { requestedProjectId },
      }),
    );
  }

  async function recordWorkspaceScopeDenied(
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    role: AuditViewerRoleDto,
  ): Promise<void> {
    await deps.uow.run((repos) =>
      appendDenied(repos, actor, {
        workspaceId,
        projectId: null,
        targetType: "workspace",
        targetId: workspaceId,
        reasonCode: "FORBIDDEN",
        extraPayload: { role },
      }),
    );
  }

  async function executeSearch(
    actor: AuditActorContext,
    scope: ResolvedAuditScope,
    filters: NormalizedAuditFilters,
  ): Promise<AuditUseCaseResult<AuditEventsSearchResponse>> {
    const projectId = filters.projectId;
    if (projectId !== undefined) {
      const allowed =
        isValidEntityId("prj", projectId) &&
        scope.allowedProjects.some((project) => project.id === projectId);
      if (!allowed) {
        await recordProjectDenied(actor, scope.workspaceId, projectId);
        return fail(404, "NOT_FOUND", "error.notFound");
      }
    } else if (scope.role !== "workspace_admin") {
      await recordWorkspaceScopeDenied(actor, scope.workspaceId, scope.role);
      return fail(403, "FORBIDDEN", "error.forbidden");
    }

    const reader = deps.auditLog;
    if (!reader) {
      return fail(503, "SERVICE_UNAVAILABLE", "error.auditNotConfigured");
    }

    const upstreamQuery = buildAuditUpstreamQuery(filters);
    const collected: AuditEventDto[] = [];
    let cursor = filters.cursor;
    let hasMore = false;
    let nextCursor: string | null = null;

    for (let page = 0; page < MAX_AUDIT_SCAN_PAGES; page += 1) {
      const remaining = filters.limit - collected.length;
      if (remaining <= 0) {
        break;
      }
      const pageCursor = cursor;

      let result;
      try {
        result =
          projectId !== undefined
            ? await reader.searchProjectScope({
                workspaceId: scope.workspaceId,
                projectId,
                actorUserId: actor.userId!,
                ...(upstreamQuery !== undefined ? { query: upstreamQuery } : {}),
                limit: remaining,
                ...(cursor !== undefined ? { cursor } : {}),
              })
            : await reader.searchWorkspaceScope({
                workspaceId: scope.workspaceId,
                ...(upstreamQuery !== undefined ? { query: upstreamQuery } : {}),
                limit: remaining,
                ...(cursor !== undefined ? { cursor } : {}),
              });
      } catch (error) {
        return mapAuditReaderError(error);
      }

      for (const event of result.events) {
        if (!isEventInScope(event, scope.workspaceId, projectId ?? null)) {
          continue;
        }
        if (!matchesAuditFilters(event, filters)) {
          continue;
        }
        collected.push(event);
        if (collected.length >= filters.limit) {
          break;
        }
      }

      cursor = result.nextCursor ?? undefined;
      hasMore = result.hasMore && cursor !== undefined && cursor !== null;
      nextCursor = hasMore ? cursor! : null;

      if (collected.length >= filters.limit) {
        break;
      }
      if (!hasMore) {
        nextCursor = null;
        break;
      }
      if (result.nextCursor === pageCursor) {
        // Defensive: never repeat the exact same upstream page ten times.
        hasMore = false;
        nextCursor = null;
        cursor = undefined;
        break;
      }
    }

    return {
      ok: true,
      data: {
        events: collected,
        totalCount: collected.length,
        hasMore,
        nextCursor,
        scope: {
          workspaceId: scope.workspaceId,
          projectId: projectId ?? null,
          role: scope.role,
        },
      },
    };
  }

  return {
    async getAuditScope(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<AuditUseCaseResult<AuditViewerScopeResponse>> {
      const resolved = await resolveScope(actor, workspaceId);
      if (!resolved.ok) {
        return resolved;
      }
      return {
        ok: true,
        data: {
          workspaceId: resolved.data.workspaceId,
          role: resolved.data.role,
          canViewWorkspaceEvents: resolved.data.canViewWorkspaceEvents,
          allowedProjects: resolved.data.allowedProjects,
          retracedConfigured: Boolean(deps.auditLog),
          viewerTokenTtlSeconds,
        },
      };
    },

    async searchAuditEvents(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      query: AuditSearchQuery,
    ): Promise<AuditUseCaseResult<AuditEventsSearchResponse>> {
      const resolved = await resolveScope(actor, workspaceId);
      if (!resolved.ok) {
        return resolved;
      }
      const filters = normalizeFilters(
        query,
        DEFAULT_AUDIT_SEARCH_LIMIT,
        MAX_AUDIT_SEARCH_LIMIT,
      );
      if (!filters.ok) {
        return filters;
      }
      return executeSearch(actor, resolved.data, filters.data);
    },

    async exportAuditEvents(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: AuditExportInput,
    ): Promise<AuditUseCaseResult<AuditExportArtifact>> {
      const resolved = await resolveScope(actor, workspaceId, "export");
      if (!resolved.ok) {
        return resolved;
      }

      if (input.format !== "json" && input.format !== "csv") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const { format: _format, ...searchInput } = input;
      const filters = normalizeFilters(
        searchInput,
        DEFAULT_AUDIT_EXPORT_LIMIT,
        MAX_AUDIT_EXPORT_LIMIT,
      );
      if (!filters.ok) {
        return filters;
      }

      const searched = await executeSearch(actor, resolved.data, filters.data);
      if (!searched.ok) {
        return searched;
      }

      const exportedAt = deps.clock.now().toISOString();
      const totalCount = searched.data.totalCount;
      if (searched.data.hasMore) {
        return fail(400, "VALIDATION_ERROR", "audit.refineExport");
      }
      const truncated = false;
      const projectId = filters.data.projectId ?? null;
      const payload: AuditExportJsonPayload = {
        exportedAt,
        workspaceId,
        projectId,
        role: resolved.data.role,
        totalCount,
        truncated,
        events: searched.data.events,
      };

      const content =
        input.format === "json"
          ? JSON.stringify(payload, null, 2)
          : "\uFEFF" + serializeAuditEventsCsv(searched.data.events);

      await deps.uow.run((repos) =>
        appendExported(repos, actor, {
          workspaceId,
          projectId,
          format: input.format as "json" | "csv",
          count: totalCount,
          truncated,
        }),
      );

      return {
        ok: true,
        data: {
          content,
          contentType:
            input.format === "json"
              ? "application/json; charset=utf-8"
              : "text/csv; charset=utf-8",
          filename: buildExportFilename(
            input.format,
            workspaceId,
            projectId,
            exportedAt,
          ),
          totalCount,
          truncated,
        },
      };
    },
  };
}
