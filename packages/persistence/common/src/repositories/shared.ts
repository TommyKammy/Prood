import { sql, type Kysely, type Transaction } from "kysely";
import type { OutboxEventRecord } from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type {
  ActorType,
  EventChannel,
  EventId,
  EventOutcome,
  OutboxId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { OutboxEventTable, ProodDatabase } from "../schema.js";

export type DbExecutor = Kysely<ProodDatabase> | Transaction<ProodDatabase>;

export interface KyselySchemaCapabilities {
  hasProjectLifecycleColumns?: boolean;
  hasCustomFieldTables?: boolean;
  hasStatusFields?: boolean;
  hasPortfolioTables?: boolean;
  hasSidebarProjectOrder?: boolean;
  hasBusinessEvents?: boolean;
  hasDedicatedReplay?: boolean;
  hasReplayCutover?: boolean;
  hasRetentionGrace?: boolean;
  hasTaskActivity?: boolean;
  hasTaskTimelineIndex?: boolean;
}

export interface KyselyRepoContext {
  readonly executor: DbExecutor;
  readonly mapError: (error: unknown) => never;
  readonly assertActive?: () => void;
  readonly driver: DbDriverKind;
  readonly schemaCapabilities?: KyselySchemaCapabilities;
}

export function escapeSqlLikePattern(normalizedValue: string): string {
  return `%${normalizedValue.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export function escapeSqlPrefixPattern(normalizedValue: string): string {
  return `${normalizedValue.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export function computeTextMatchRank(titleNorm: string, queryNorm: string): number {
  if (titleNorm === queryNorm) return 0;
  if (titleNorm.startsWith(queryNorm)) return 1;
  if (titleNorm.includes(queryNorm)) return 2;
  return 3;
}

export function buildSqliteFtsMatch(
  normalizedQuery: string,
  titleOnly: boolean,
): string {
  const phrase = `"${normalizedQuery.replaceAll('"', '""')}"`;
  return titleOnly ? `search_title_norm : ${phrase}` : phrase;
}

/**
 * Safely extracts a PostgreSQL-bindable `operationId` from JSON payload text,
 * rejecting malformed JSON, empty IDs, and embedded NUL characters.
 */
export function extractSafeOperationId(
  rawJson: string,
  options?: { allowNestedDecision?: boolean },
): string | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const top = typeof rec.operationId === "string" ? rec.operationId : null;
    if (top && top.length > 0 && !top.includes("\0")) {
      return top;
    }
    if (
      options?.allowNestedDecision &&
      rec.decision &&
      typeof rec.decision === "object" &&
      !Array.isArray(rec.decision)
    ) {
      const nested = (rec.decision as Record<string, unknown>).operationId;
      if (typeof nested === "string" && nested.length > 0 && !nested.includes("\0")) {
        return nested;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Safely extracts a PostgreSQL-bindable `requestId` from JSON payload text,
 * rejecting malformed JSON, empty IDs, and embedded NUL characters.
 */
export function extractSafeRequestId(rawJson: string): string | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const reqId = (parsed as Record<string, unknown>).requestId;
    if (typeof reqId === "string" && reqId.length > 0 && !reqId.includes("\0")) {
      return reqId;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Detects a missing collaboration table so read paths can stay compatible with
 * pre-v18 schemas (migration tests intentionally exercise older versions).
 */
export function isMissingRelationError(error: unknown, table: string): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const lower = message.toLowerCase();
  return (
    lower.includes(table.toLowerCase()) &&
    (lower.includes("no such table") ||
      lower.includes("does not exist") ||
      lower.includes("undefined table"))
  );
}

export function toOutboxEventRecord(row: OutboxEventTable): OutboxEventRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: row.id as OutboxId,
    eventId: row.event_id as EventId,
    schemaVersion: Number(row.schema_version),
    workspaceId: row.workspace_id as WorkspaceId | null,
    projectId: row.project_id as ProjectId | null,
    eventType: row.event_type,
    action: row.action,
    outcome: row.outcome as EventOutcome,
    actorUserId: row.actor_user_id as UserId | null,
    actorType: row.actor_type as ActorType,
    channel: row.channel as EventChannel,
    targetType: row.target_type,
    targetId: row.target_id,
    reasonCode: row.reason_code,
    payload,
    occurredAt: row.occurred_at,
    deliveryStatus: row.delivery_status as OutboxEventRecord["deliveryStatus"],
    attempts: Number(row.attempts),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    nextAttemptAt: row.next_attempt_at,
    deliveredAt: row.delivered_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

export const IN_CLAUSE_BATCH_SIZE = 200;

export async function runQuery<T>(
  fn: () => Promise<T>,
  mapError: (error: unknown) => never,
  assertActive?: () => void,
): Promise<T> {
  assertActive?.();
  try {
    return await fn();
  } catch (error) {
    return mapError(error);
  }
}

const lifecycleColumnPresentCache = new WeakSet<DbExecutor>();

/**
 * Checks whether the `projects` table includes the v36 `deleted_at` lifecycle
 * column so pre-v36 migration tests remain compatible until `v36` runs.
 */
export async function hasProjectLifecycleColumns(
  ctx: KyselyRepoContext,
): Promise<boolean> {
  if (ctx.schemaCapabilities?.hasProjectLifecycleColumns) {
    return true;
  }
  if (lifecycleColumnPresentCache.has(ctx.executor)) {
    return true;
  }
  const present = await runQuery(
    async () => {
      if (ctx.driver === "postgres") {
        const res = await sql<{ present: string | null }>`
          SELECT column_name AS present
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'projects'
            AND column_name = 'deleted_at'
          LIMIT 1
        `.execute(ctx.executor);
        return Boolean(res.rows[0]?.present);
      }
      const res = await sql<{ name: string | null }>`
        SELECT name
        FROM pragma_table_info('projects')
        WHERE name = 'deleted_at'
        LIMIT 1
      `.execute(ctx.executor);
      return Boolean(res.rows[0]?.name);
    },
    ctx.mapError,
    ctx.assertActive,
  );
  if (present) {
    lifecycleColumnPresentCache.add(ctx.executor);
    if (ctx.schemaCapabilities) {
      ctx.schemaCapabilities.hasProjectLifecycleColumns = true;
    }
  }
  return present;
}

const customFieldTablesPresentCache = new WeakSet<DbExecutor>();

/**
 * Checks whether `v40` custom-field tables exist so pre-v40 migration upgrade
 * tests creating or reading tasks remain compatible until `v40` runs.
 */
export async function hasCustomFieldTables(
  ctx: KyselyRepoContext,
): Promise<boolean> {
  if (ctx.schemaCapabilities?.hasCustomFieldTables) {
    return true;
  }
  if (customFieldTablesPresentCache.has(ctx.executor)) {
    return true;
  }
  const present = await runQuery(
    async () => {
      if (ctx.driver === "postgres") {
        const res = await sql<{ present: string | null }>`
          SELECT table_name AS present
          FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name = 'custom_field_definitions'
          LIMIT 1
        `.execute(ctx.executor);
        return Boolean(res.rows[0]?.present);
      }
      const res = await sql<{ name: string | null }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name = 'custom_field_definitions'
        LIMIT 1
      `.execute(ctx.executor);
      return Boolean(res.rows[0]?.name);
    },
    ctx.mapError,
    ctx.assertActive,
  );
  if (present) {
    customFieldTablesPresentCache.add(ctx.executor);
    if (ctx.schemaCapabilities) {
      ctx.schemaCapabilities.hasCustomFieldTables = true;
    }
  }
  return present;
}

const portfolioTablesPresentCache = new WeakSet<DbExecutor>();

/**
 * Checks whether `v41` portfolio/capacity tables exist so pre-v41 migration
 * upgrade tests remain compatible until `v41` runs.
 */
export async function hasPortfolioTables(
  ctx: KyselyRepoContext,
): Promise<boolean> {
  if (ctx.schemaCapabilities?.hasPortfolioTables) {
    return true;
  }
  if (portfolioTablesPresentCache.has(ctx.executor)) {
    return true;
  }
  const present = await runQuery(
    async () => {
      if (ctx.driver === "postgres") {
        const res = await sql<{ present: string | null }>`
          SELECT table_name AS present
          FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name = 'portfolios'
          LIMIT 1
        `.execute(ctx.executor);
        return Boolean(res.rows[0]?.present);
      }
      const res = await sql<{ name: string | null }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name = 'portfolios'
        LIMIT 1
      `.execute(ctx.executor);
      return Boolean(res.rows[0]?.name);
    },
    ctx.mapError,
    ctx.assertActive,
  );
  if (present) {
    portfolioTablesPresentCache.add(ctx.executor);
    if (ctx.schemaCapabilities) {
      ctx.schemaCapabilities.hasPortfolioTables = true;
    }
  }
  return present;
}

/** DB timestamps are UTC ISO strings. Zero means due now, null means no sample. */
export function dueAgeSeconds(nowIso: string, dueAt: string | null | undefined): number | null {
  if (!dueAt) return null;
  const elapsed = Date.parse(nowIso) - Date.parse(dueAt);
  return Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 1000)) : null;
}
